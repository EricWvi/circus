// The states panel's text, in its own `devStates` namespace: kept here, out
// of the app's catalogs, and added to the app's i18n instance at run time.
// Entry, sub-state and category titles come from the registry.

import { i18n } from "@/i18n/i18n"

import { CATEGORIES, type Entry, type Text } from "./registry"

export const NS = "devStates"

const en = {
  button: "States",
  open: "Open the states panel (Shift+S)",
  activeFaults: "Active switches:",
  title: "States",
  close: "Close the states panel",
  search: "Search names, ids and i18n keys",
  noResults: "No entry matches.",
  switches: "Global switches",
  theme: "Theme",
  themeUser: "User's",
  themeLight: "Light",
  themeDark: "Dark",
  themeSystem: "System",
  language: "Language",
  languageUser: "User's",
  languageSystem: "System",
  languageEn: "English",
  languageZh: "中文",
  slow: "Slow network",
  slowOff: "Off",
  slowDelay: "3 s per call",
  slowHang: "Hang",
  fail: "API failure",
  failNone: "No call fails",
  failCount_one: "{{count}} target",
  failCount_other: "{{count}} targets",
  failFilter: "Filter calls",
  failQueries: "All queries",
  failMutations: "All mutations",
  failCode: "Error code",
  failClear: "Clear",
  stream: "Session stream",
  streamOff: "Stays up",
  streamFlaky: "Drops once",
  streamDown: "Stays down",
  developerMode: "Developer mode",
  developerAsStored: "As is",
  developerOn: "On",
  developerOff: "Off",
  clockSkew: "Clock skew (s)",
  clockSkewHint: "The mock server's clock ahead of the browser's, in seconds (negative: behind). Applies on replay.",
  keyboardNavigation: "Keyboard navigation",
  keyboardNavigationHint: "The page behaves as if the user navigated with the keyboard, and the pointer doesn't end it: focus rings show.",
  keep: "Keep data when switching",
  keepHint: "Switching only goes to the route and runs the play, without rebuilding the data or signing in.",
  entries_one: "{{count}} entry",
  entries_other: "{{count}} entries",
  expand: "Show details of {{name}}",
  collapse: "Hide details of {{name}}",
  keys: "i18n keys",
  subStates: "Sub-states",
  base: "Base",
  current: "Current",
  noCurrent: "No scenario",
  replay: "Replay",
  copyLink: "Copy link",
  copied: "Link copied",
  copyId: "Copy {{id}}",
  copiedId: "Copied {{id}}",
  playRunning: "Playing: {{step}}",
  playFailed: "Play failed at: {{step}}",
  playDone: "Play done",
} as const

type Catalog = { [K in keyof typeof en]: string }

const zh: Catalog = {
  button: "状态",
  open: "打开状态面板（Shift+S）",
  activeFaults: "已开启的开关：",
  title: "状态",
  close: "关闭状态面板",
  search: "搜索名称、id 和文案 key",
  noResults: "没有匹配的条目。",
  switches: "全局开关",
  theme: "主题",
  themeUser: "账户的",
  themeLight: "浅色",
  themeDark: "深色",
  themeSystem: "跟随系统",
  language: "语言",
  languageUser: "账户的",
  languageSystem: "跟随系统",
  languageEn: "English",
  languageZh: "中文",
  slow: "慢网络",
  slowOff: "关",
  slowDelay: "每次调用 3 秒",
  slowHang: "永远挂起",
  fail: "接口失败",
  failNone: "没有调用失败",
  failCount_one: "{{count}} 个目标",
  failCount_other: "{{count}} 个目标",
  failFilter: "筛选调用",
  failQueries: "全部查询",
  failMutations: "全部变更",
  failCode: "错误码",
  failClear: "清除",
  stream: "会话事件流",
  streamOff: "保持连接",
  streamFlaky: "断开一次",
  streamDown: "一直断开",
  developerMode: "开发者模式",
  developerAsStored: "保持原样",
  developerOn: "开",
  developerOff: "关",
  clockSkew: "时钟偏差（秒）",
  clockSkewHint: "mock 服务器的时钟比浏览器快多少秒（负数为慢），重放后生效。",
  keyboardNavigation: "键盘导航",
  keyboardNavigationHint: "页面表现得像用户在用键盘导航，指针操作也不会结束它：焦点环会显示。",
  keep: "切换时保留数据",
  keepHint: "切换时只跳转路由并执行 play，不重建数据，也不重新登录。",
  entries_one: "{{count}} 个条目",
  entries_other: "{{count}} 个条目",
  expand: "展开 {{name}} 的详情",
  collapse: "收起 {{name}} 的详情",
  keys: "文案 key",
  subStates: "子状态",
  base: "默认",
  current: "当前",
  noCurrent: "没有场景",
  replay: "重放",
  copyLink: "复制链接",
  copied: "已复制链接",
  copyId: "复制 {{id}}",
  copiedId: "已复制 {{id}}",
  playRunning: "正在执行：{{step}}",
  playFailed: "play 失败于：{{step}}",
  playDone: "play 已完成",
}

/** Adds the panel's catalogs, with the titles of `entries`, to the app's i18n. */
export function registerCatalogs(entries: readonly Entry[]) {
  const texts: Record<string, Text> = {}
  for (const c of CATEGORIES) texts[`category.${c.id}`] = c.title
  for (const e of entries) {
    texts[`entry.${e.id}.title`] = e.title
    for (const s of e.subStates ?? []) texts[`entry.${e.id}.sub.${s.id}`] = s.title
  }
  const pick = (lang: keyof Text) => Object.fromEntries(Object.entries(texts).map(([k, v]) => [k, v[lang]]))
  // Keys contain dots inside ids, so they are stored flat.
  i18n.addResourceBundle("en", NS, { ...en, ...pick("en") }, true, true)
  i18n.addResourceBundle("zh-CN", NS, { ...zh, ...pick("zh") }, true, true)
}

/** The panel's text for `key` in the current language. */
export const tt = (key: string, options?: Record<string, unknown>): string =>
  i18n.t(key as never, { ns: NS, keySeparator: false, ...options } as never) as unknown as string

export const entryTitle = (e: Entry) => tt(`entry.${e.id}.title`)
export const subStateTitle = (e: Entry, id: string) => tt(`entry.${e.id}.sub.${id}`)
export const categoryTitle = (id: string) => tt(`category.${id}`)
