# 设置

[English](settings.md) | 中文

属于[设计规则](../design.zh.md)。

用户设置（`/settings`）和项目设置（`/p/:projectId/settings`）的布局相同：页面标题（参见[页面](pages.zh.md)）下面是若干带标题的分组，每个分组里每行一项设置。组件位于 [src/components/setting-row.tsx](../../src/components/setting-row.tsx)，下文的所有间距和字号都定义在那里：使用这些组件的页面自己不写任何间距和字号。

## 结构

```tsx
<div className="mx-auto flex w-full max-w-190 flex-col gap-10 px-4 py-8">
  <PageTitle title={t("settings.title")} />
  <SettingSection id="settings-account" title={t("settings.account")}>
    <SettingRows>
      <SettingRow
        title={<label htmlFor="developer-mode">{t("…")}</label>}
        description={t("…")}
        descriptionId="developer-mode-description"
        busy={pending}
        control={<Switch id="developer-mode" aria-describedby="developer-mode-description" … />}
        problem={failed && <SettingProblem>{t("…")}</SettingProblem>}
      />
    </SettingRows>
  </SettingSection>
</div>
```

- **`SettingSection`**：一个标题（`h2`）及其下属的内容，相对页面标题略微缩进。屏幕阅读器用这个标题来称呼该分组。
- **`SettingRows`**：分组里的各行，行与行之间有分隔线。只有一行的分组也要用它。
- **`SettingRow`**：左边是设置的名称和描述，右边是它的控件。

## 间距

像素值按 Medium 界面字号计算。

| 位置 | 数值 |
| --- | --- |
| 分组之间 | 40px（页面列） |
| 分组相对页面标题的缩进 | 4px |
| 标题 | 18px，半粗体 |
| 标题到第一行（或块） | 24px |
| 行的上方和下方，到分隔线 | 16px |
| 名称到描述 | 4px，两者都是 14px |
| 文字到控件 | 至少 64px，手机上至少 32px |
| 行到其下方的失败提示 | 8px |

## 控件

- 控件靠右边缘，与文字垂直居中。文字最宽 576px。在手机上，如果文字旁边放不下控件（文字至少要留 192px），控件就移到文字下方。
- **选项、开关、数字**：直接放控件本身，一改就保存。保存期间显示新值，控件保持可用，这样焦点不会丢失，但会忽略后续改动；`busy` 会在名称旁显示一个加载转圈。
- **文字，或一行放不下的东西**（名称、URL、位置列表、脚本）：先是 `SettingValue`，最宽 240px（加 `wide` 时为 320px，用于 URL、位置或脚本），然后是 `SettingEditButton`，一个打开对话框的铅笔按钮（参见[对话框](dialogs.zh.md)；名称用 `RenameDialog`）。一行放不下的东西显示摘要（第一个位置和总数、脚本的行数）。没有设置时，值会如实显示（“未设置”）。不要把值就地变成输入框。在比手机宽（640px）的屏幕上，空间不够时值会截断，并和铅笔按钮一起留在右侧。只有两者连 96px 都分不到时，才移到文字下方，比如在小窗口里用 Large 界面字号并打开侧栏时。
- **操作**（删除项目）：放操作按钮，由描述说明它会做什么。
- **未设置时跟随另一项的设置**（终端字体跟随代码字体）：照它所跟随的那一项来做，未设置的状态写明它跟随什么（“与代码字体相同”）；数字框留空表示跟随的那个值，并把这个值显示为占位文字。

失败提示以 `SettingProblem` 的形式显示在行下方，直到下一次尝试。上面那一行原地不动，控件恢复显示已保存的值。在对话框中修改的设置，失败提示显示在对话框里。

## 随项目版本保存

项目设置里需要花时间编辑的部分（位置、初始化脚本），保存时会带上打开对话框那一刻的项目版本，因此不会覆盖别处做的修改。这类对话框是 [ProjectSectionDialog](../../src/components/projects/project-section-dialog.tsx)，每次打开都重新挂载：先是各个字段，然后是保存失败的原因，或者提示项目已在别处被修改，并附一个按钮，按项目当前的状态重置字段（有改动时是“放弃并重新载入”，点了直接丢弃改动、不再确认；没有改动时是“重新载入”），最后是“取消”和“保存”。没有改动时点“保存”只会关闭对话框；保存成功也会关闭对话框；保存期间则怎样都关不掉。没有改动的对话框会在项目被别处修改时同步更新。对话框里的文件夹选择器以对话框为中心定位，和新建项目对话框一样。多个字段中某一个字段的错误（比如某个位置的路径）显示在该字段下方。

初始化脚本在[代码编辑器](code.zh.md)中编辑，编辑器上方是一张脚本可用的环境变量表：每个变量名带一个复制按钮（[CopyButton](../../src/components/copy-button.tsx)），后面是它的说明，在手机上说明换到变量名下方。这个对话框设置了 `keepsSize`：保存被拒绝时，提示信息占用的是编辑器的空间，对话框尺寸不变。

## 检查

把页面和用户设置页并排截图，两种语言和手机宽度都要看：标题、行和分隔线之间的间距应当一致。然后测量控件位置（`boundingBox()`）：一是行下方出现失败提示的前后，二是对话框里保存被拒绝的前后。
