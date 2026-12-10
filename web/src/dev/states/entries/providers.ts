import type { Play } from "../play"
import type { Entry } from "../registry"

const escape = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")

/** Names that start with `text` (a disabled provider item ends in the worker it is bound to, an option in its note). */
const startsWith = (text: string) => new RegExp(`^${escape(text)}`)

/** Scrolls what a play waited for to the middle of its scroll container, for the screenshot and the viewer. */
const reveal = (el: Element) => el.scrollIntoView({ block: "center" })

/** Opens the add provider dialog from the page's Add menu. */
async function openNew(p: Play) {
  await p.click("button", p.t("devices.addAction"))
  await p.click("menuitem", p.t("devices.addProvider"))
  return p.find("dialog", p.t("providers.form.newTitle"))
}

/** Opens the edit dialog of the provider `name`. */
async function openEdit(p: Play, name: string) {
  await p.click("button", p.t("providers.editFor", { name }))
  return p.find("dialog", p.t("providers.form.editTitle", { name }))
}

/** Opens the delete dialog of the provider `name`. */
async function openDelete(p: Play, name: string) {
  await p.click("button", p.t("providers.deleteFor", { name }))
  return p.find("dialog", p.t("providers.deleteTitle", { name }))
}

/** Deletes the provider `name` and waits for the refusal `refusal`. */
async function deleteRefused(p: Play, name: string, refusal: string) {
  const dialog = await openDelete(p, name)
  await p.click("button", p.t("common.delete"), { within: dialog })
  await p.findText(refusal)
}

/** Chooses `provider` for `agent` on `worker` from its chip's provider menu. */
async function chooseProvider(p: Play, agent: string, worker: string, provider: string) {
  await p.click("button", p.t("devices.agents.provider.buttonLabel", { agent, worker }))
  await p.click("menuitemradio", startsWith(provider))
}

/** The Codex credential choice of the add provider dialog. */
async function newCodex(p: Play, credential: "codex_api_key" | "codex_chatgpt") {
  await p.click("radio", p.t("providers.form.agents.codex"))
  if (credential === "codex_chatgpt") await p.click("radio", p.t("providers.form.credentials.codex_chatgpt"))
}

/** Waits until the field labeled `label` shows the placeholder `text`. */
async function placeholder(p: Play, label: string, text: string) {
  const field = await p.field(label)
  await p.until(`the placeholder "${text}"`, () => field.getAttribute("placeholder") === text)
}

/** Logs ChatGPT Pro out (the seed has it logged in). */
async function logOut(p: Play) {
  await p.click("button", p.t("providers.account.logoutFor", { name: "ChatGPT Pro" }))
  const dialog = await p.find("dialog", p.t("providers.logout.title"))
  await p.click("button", p.t("providers.logout.confirm"), { within: dialog })
  await p.find("button", p.t("providers.account.loginFor", { name: "ChatGPT Pro" }))
}

/** Deletes devbox's worker, which ChatGPT Pro's login is bound to. */
async function deleteDevboxWorker(p: Play) {
  await p.click("button", p.t("devices.actionsWorker", { name: "devbox" }))
  await p.click("menuitem", p.t("devices.deleteAction"))
  const dialog = await p.find("dialog", p.t("devices.delete.titleWorker", { name: "devbox" }))
  await p.click("button", p.t("devices.delete.confirm"), { within: dialog })
  await p.until("the dialog to close", () => !dialog.isConnected)
}

/** Shows the code of the login `?mock=codexlogin` leaves running. */
async function showCode(p: Play) {
  await p.click("button", p.t("providers.account.showCodeFor", { name: "ChatGPT Pro" }))
  await p.find("dialog", p.t("providers.login.title"))
  await p.findText(p.t("providers.login.steps"))
}

/**
 * Types each value into the field labeled `label` and submits the dialog,
 * waiting for the error each one brings: a tour of the field's rules, for
 * the coverage scan; the scenario then shows its own values.
 */
async function tour(p: Play, label: string, cases: [value: string, error: RegExp][], submit = p.t("common.create")) {
  const field = await p.field(label)
  for (const [value, error] of cases) {
    await p.fill(field, value)
    await p.click("button", submit)
    await p.findText(error)
  }
  await p.fill(field, "")
}

/** Every rule of the add provider dialog's fields that the server's own checks don't decide. */
async function tourProviderRules(p: Play) {
  const long = (n: number) => "a".repeat(n)
  await tour(p, p.t("common.name"), [
    [long(65), p.tp("validation.providerNameTooLong")],
    ["Bad\u0007name", p.tp("validation.providerNameControlChars")],
  ])
  await tour(p, p.t("providers.form.baseUrl"), [
    [`https://${long(2050)}`, p.tp("validation.baseUrlTooLong")],
    ["https://llm example.com", p.tp("validation.baseUrlChars")],
    ["https://llm.exämple.com", p.tp("validation.baseUrlHostAscii")],
    ["llm.example.com", p.tp("validation.baseUrlInvalid")],
    ["https://llm.example.com/?beta=1", p.tp("validation.baseUrlQuery")],
    [`https://${`${long(60)}.`.repeat(5)}com`, p.tp("validation.baseUrlHostTooLong")],
    ["https://llm..example.com", p.tp("validation.baseUrlHostEmptyLabel")],
    [`https://${long(64)}.example.com`, p.tp("validation.baseUrlHostLongLabel")],
    ["https://-llm.example.com", p.tp("validation.baseUrlHostHyphen")],
    ["https://llm.example.123", p.tp("validation.baseUrlHostNumeric")],
    ["https://llm.example.com/v1/{model}", p.tp("validation.baseUrlPathChars")],
  ])
  await tour(p, p.t("providers.form.key"), [
    [long(4097), p.tp("validation.keyTooLong")],
    ["sk ant", p.tp("validation.keyChars")],
  ])
  await tour(p, p.t("providers.form.opusModel"), [
    [long(257), p.tp("validation.modelTooLong")],
    ["claude opus", p.tp("validation.modelChars")],
  ])
  await p.click("button", p.t("providers.form.addVariable"))
  await p.click("button", p.t("providers.form.addVariable"))
  await p.type("textbox", p.t("providers.form.variableValueFor", { n: 1 }), "1")
  await p.type("textbox", p.t("providers.form.variableValueFor", { n: 2 }), "1")
  await p.type("textbox", p.t("providers.form.variableNameFor", { n: 2 }), "HTTP_PROXY")
  await tour(p, p.t("providers.form.variableNameFor", { n: 1 }), [
    ["", p.tp("validation.envNameRequired")],
    [`X${"_".repeat(128)}`, p.tp("validation.envNameTooLong")],
    ["CIRCUS_HOME", p.tp("validation.envNameReserved")],
    ["ANTHROPIC_BASE_URL", p.tp("validation.envNameEndpoint")],
    ["HTTP_PROXY", p.tp("validation.envNameDuplicate")],
  ])
  await tour(p, p.t("providers.form.variableValueFor", { n: 2 }), [[long(70_000), p.tp("validation.envTooLarge")]])
  await p.click("button", p.t("providers.form.removeVariable", { n: 2 }))
  await p.click("button", p.t("providers.form.removeVariable", { n: 1 }))
  await p.click("radio", startsWith(p.t("providers.form.credentials.oauth")))
  await tour(p, p.t("providers.form.token"), [
    [long(4097), p.tp("validation.tokenTooLong")],
    ["sk ant oat", p.tp("validation.tokenChars")],
  ])
  await p.click("radio", startsWith(p.t("providers.form.credentials.api")))
}

export const providersEntries: Entry[] = [
  {
    id: "providers.list",
    category: "providers",
    title: { en: "Providers", zh: "提供方列表" },
    description: {
      en: "Every kind of provider row, with usage windows (per-model ones with and without a model name, one past its reset), what each worker using it offers (a Codex catalog with efforts and tiers), unreadable secrets and the delete dialog's refusals.",
      zh: "各种提供方行：用量窗口（按模型的窗口，有和没有模型名，以及一个已过重置时间的窗口）、每个使用它的工作节点提供的模型（含推理强度和服务档位的 Codex 目录）、无法读取的密钥，以及删除对话框的各种拒绝。",
    },
    // Claude Max with per-model windows.
    presets: ["fable"],
    route: "/devices#providers",
    keys: [
      "providers.title",
      "providers.defaultEndpoint",
      "providers.schemes.x_api_key",
      "providers.schemes.bearer",
      "providers.keyLabel",
      "providers.tokenLabel",
      "providers.codexKeyLabel",
      "providers.codexBoundTo",
      "providers.account.label",
      "providers.account.loggedInAs",
      "providers.account.plan",
      "providers.account.logout",
      "providers.offers.count_other",
      "providers.offers.countSeparator",
      "providers.offers.show",
      "providers.offers.label",
      "providers.offers.default",
      "providers.offers.efforts",
      "providers.offers.defaultEffort",
      "providers.offers.tiers",
      "providers.offers.fastTier",
      "providers.offers.noTiers",
      "providers.offers.offline",
      "providers.usage.label",
      "providers.usage.reportedAt",
      "providers.usage.windows.five_hour",
      "providers.usage.windows.seven_day",
      "providers.usage.windows.seven_day_opus",
      "providers.usage.modelWindow",
      "providers.usage.modelWindowUnnamed",
      "providers.usage.percent",
      "providers.usage.reset",
      "providers.usage.resetHint",
      "providers.usage.resetsIn",
      "providers.usage.resetsAt",
      "providers.usage.nearLimit",
      "providers.variables_one",
      "providers.variables_other",
      "providers.noWorkers",
      "providers.workersLabel",
      "providers.sessions",
      "providers.sessionsUnlimited",
      "providers.secretsUnreadable",
      "providers.reenterSecrets",
      "providers.edit",
      "providers.editFor",
      "providers.deleteFor",
      "providers.deleteTitle",
      "providers.deleteDescription",
      "providers.deleteDescriptionOAuth",
      "providers.deleteDescriptionCodexKey",
      "providers.deleteDescriptionChatgpt",
      "providers.deleteInUse_one",
      "providers.deleteInUse_other",
      "providers.deleteInUseCodex_one",
      "providers.deleteLoginBusy",
    ],
    subStates: [
      {
        id: "fable-reset",
        title: { en: "Fable's weekly window reset", zh: "Fable 的每周窗口已重置" },
        presets: ["fablereset"],
        landmark: "providers.usage.modelWindow",
      },
      {
        id: "catalog",
        title: { en: "Codex model catalog", zh: "Codex 模型目录" },
        play: async (p) => {
          await p.click("button", p.t("providers.offers.show", { worker: "devbox", name: "ChatGPT Pro" }))
          reveal(await p.find("list", p.t("providers.offers.label")))
        },
      },
      {
        id: "claude-models",
        title: { en: "Claude Code models of a worker", zh: "工作节点的 Claude Code 模型" },
        play: async (p) => {
          await p.click("button", p.t("providers.offers.show", { worker: "cloud-runner", name: "Claude Max" }))
          reveal(await p.find("list", p.t("providers.offers.label")))
        },
      },
      {
        id: "delete-api",
        title: { en: "Delete refused, one worker", zh: "删除被拒（一个工作节点）" },
        play: async (p) => {
          await deleteRefused(p, "Anthropic", p.t("providers.deleteInUse", { count: 1, workers: "eric-mbp" }))
        },
      },
      {
        id: "delete-api-many",
        title: { en: "Delete refused, several workers", zh: "删除被拒（多个工作节点）" },
        play: async (p) => {
          await chooseProvider(p, "Claude Code", "eric-win", "Anthropic")
          await deleteRefused(p, "Anthropic", p.t("providers.deleteInUse", { count: 2, workers: ["eric-mbp", "eric-win"].join(p.t("common.listSeparator")) }))
        },
      },
      {
        id: "delete-oauth",
        title: { en: "Delete OAuth provider", zh: "删除 OAuth 提供方" },
        play: async (p) => {
          await openDelete(p, "Claude Max")
          await p.findText(p.t("providers.deleteDescriptionOAuth"))
        },
      },
      {
        id: "delete-codex-key",
        title: { en: "Delete API key provider", zh: "删除 API key 提供方" },
        play: async (p) => {
          await openDelete(p, "OpenAI API")
          await p.findText(p.t("providers.deleteDescriptionCodexKey"))
        },
      },
      {
        id: "delete-chatgpt",
        title: { en: "Delete ChatGPT login", zh: "删除 ChatGPT 登录" },
        play: async (p) => {
          await deleteRefused(p, "ChatGPT Pro", p.t("providers.deleteInUseCodex", { count: 1, workers: "devbox" }))
        },
      },
      {
        id: "delete-login-busy",
        title: { en: "Delete during login", zh: "登录进行中删除" },
        presets: ["codexlogin"],
        play: async (p) => {
          await chooseProvider(p, "Codex", "devbox", "OpenAI API")
          await deleteRefused(p, "ChatGPT Pro", p.t("providers.deleteLoginBusy"))
        },
      },
    ],
  },
  {
    id: "providers.accounts",
    category: "providers",
    title: { en: "Accounts, usage and offered models", zh: "账号、用量和提供的模型" },
    description: {
      en: "Provider edge states: ChatGPT accounts that need a new login, have no email or an unknown state, two workers whose Claude Code versions offer different models with one subscription, a worker that offers one model, none, hasn't reported yet or has an outdated Claude Code, usage near and at its limits in every kind of window, and OAuth and Codex secrets that can't be read.",
      zh: "提供方的边缘状态：需要重新登录、没有邮箱或状态未知的 ChatGPT 账号，Claude Code 版本不同、同一订阅提供不同模型的两个工作节点，只提供一个模型、不提供模型、还没上报或 Claude Code 版本过旧的工作节点，各种用量窗口接近或达到上限，以及无法读取的 OAuth 和 Codex 密钥。",
    },
    presets: ["providers"],
    route: "/devices#providers",
    keys: [
      "providers.account.needs_login",
      "providers.account.needsLoginHint",
      "providers.account.logged_in",
      "providers.account.unspecified",
      "providers.offers.count_one",
      "providers.offers.none",
      "providers.offers.notReported",
      "providers.offers.agentState",
      "providers.usage.windows.primary",
      "providers.usage.windows.secondary",
      "providers.usage.windows.seven_day_sonnet",
      "providers.usage.bucket",
      "providers.usage.nearLimit",
      "providers.usage.limitReached",
      "providers.secretsUnreadable",
      "providers.secretsUnreadableOAuth",
      "providers.secretsUnreadableCodexKey",
      "providers.reenterSecrets",
      "providers.form.tokenReenterHint",
      "providers.form.keyReenterHint",
      "providers.form.codexWorkerOffline",
    ],
    subStates: [
      {
        id: "catalog-one",
        title: { en: "Catalog of one model", zh: "只有一个模型的目录" },
        play: async (p) => {
          await p.click("button", p.t("providers.offers.show", { worker: "eric-mbp", name: "ChatGPT Plus" }))
          reveal(await p.find("list", p.t("providers.offers.label")))
        },
      },
      {
        id: "cli-versions",
        title: { en: "Workers offering different models", zh: "提供不同模型的工作节点" },
        play: async (p) => {
          await p.click("button", p.t("providers.offers.show", { worker: "cloud-runner", name: "Claude Max" }))
          await p.click("button", p.t("providers.offers.show", { worker: "old-runner", name: "Claude Max" }))
          reveal(await p.findText("claude-fable-5-1"))
        },
      },
      {
        id: "edit-oauth-unreadable",
        title: { en: "Re-enter an OAuth token", zh: "重新输入 OAuth 令牌" },
        play: async (p) => {
          await openEdit(p, "Old Max")
          await p.findText(p.t("providers.form.tokenReenterHint"))
        },
      },
      {
        id: "edit-codex-unreadable",
        title: { en: "Re-enter a Codex key", zh: "重新输入 Codex key" },
        play: async (p) => {
          await openEdit(p, "OpenAI staging")
          await p.findText(p.t("providers.form.keyReenterHint"))
        },
      },
      {
        id: "worker-offline",
        title: { en: "Offline worker with Codex", zh: "上报过 Codex 的离线工作节点" },
        play: async (p) => {
          await openNew(p)
          await newCodex(p, "codex_chatgpt")
          await p.click("combobox", p.t("providers.form.codexWorker"))
          await p.find("option", startsWith("eric-win"))
        },
      },
    ],
  },
  {
    id: "providers.form",
    category: "providers",
    title: { en: "Provider form", zh: "提供方表单" },
    description: {
      en: "Adding and editing a provider: each agent and credential type, stored and unreadable secrets, variables and validation.",
      zh: "添加和编辑提供方：每种 agent 和凭据类型、已存储和无法读取的密钥、环境变量和校验。",
    },
    route: "/devices",
    play: async (p) => {
      await openNew(p)
    },
    keys: [
      "providers.form.newTitle",
      "providers.form.editTitle",
      "providers.form.agent",
      "providers.form.agents.claude_code",
      "providers.form.agents.codex",
      "providers.form.agents.opencode",
      "providers.form.agentUnavailable",
      "providers.form.credential",
      "providers.form.credentials.api",
      "providers.form.credentials.oauth",
      "providers.form.credentials.codex_api_key",
      "providers.form.credentials.codex_chatgpt",
      "providers.form.endpoint",
      "providers.form.baseUrl",
      "providers.form.baseUrlPlaceholder",
      "providers.form.scheme",
      "providers.form.schemeOptions.x_api_key",
      "providers.form.schemeOptions.bearer",
      "providers.form.key",
      "providers.form.keyStored",
      "providers.form.keyKeepHint",
      "providers.form.keyReenterHint",
      "providers.form.keySwitchHint",
      "providers.form.token",
      "providers.form.tokenHelp",
      "providers.form.tokenStored",
      "providers.form.tokenKeepHint",
      "providers.form.codexKey",
      "providers.form.codexKeyHelp",
      "providers.form.codexCredentialFixed",
      "providers.form.codexWorker",
      "providers.form.codexWorkerPlaceholder",
      "providers.form.codexWorkerHelp",
      "providers.form.codexWorkerNotInstalled",
      "providers.form.codexWorkerNone",
      "providers.form.codexWorkerFixedHelp",
      "providers.form.codexLoginLater",
      "providers.form.showSecret",
      "providers.form.models",
      "providers.form.modelsHint",
      "providers.form.fableModel",
      "providers.form.opusModel",
      "providers.form.sonnetModel",
      "providers.form.haikuModel",
      "providers.form.variables",
      "providers.form.addVariable",
      "providers.form.variableNameFor",
      "providers.form.variableValueFor",
      "providers.form.removeVariable",
      "providers.form.emptyValue",
      "providers.form.emptyValueFor",
      "providers.form.emptyValueHint",
      "providers.form.emptyValuePlaceholder",
      "providers.form.valueStored",
      "providers.form.valueStoredEmpty",
      "providers.form.valueKeepHint",
      "providers.form.valueReenter",
      "providers.form.maxVariables",
      "providers.form.maxSessions",
      "providers.form.maxSessionsHint",
      "providers.form.maxSessionsPlaceholder",
      "validation.providerNameTaken",
      "validation.baseUrlUserInfo",
      "validation.keyRequired",
      "validation.envNamePattern",
      "validation.envValueRequired",
      "validation.maxSessionsRange",
    ],
    subStates: [
      {
        id: "new-oauth",
        title: { en: "OAuth token", zh: "OAuth 令牌" },
        play: async (p) => {
          await openNew(p)
          await p.click("radio", startsWith(p.t("providers.form.credentials.oauth")))
          await p.find("textbox", p.t("providers.form.token")).catch(() => p.field(p.t("providers.form.token")))
        },
      },
      {
        id: "new-codex-key",
        title: { en: "Codex API key", zh: "Codex API key" },
        play: async (p) => {
          await openNew(p)
          await newCodex(p, "codex_api_key")
          await p.findText(p.t("providers.form.codexKeyHelp"))
        },
      },
      {
        id: "new-chatgpt",
        title: { en: "ChatGPT login", zh: "ChatGPT 登录" },
        play: async (p) => {
          await openNew(p)
          await newCodex(p, "codex_chatgpt")
          await p.click("combobox", p.t("providers.form.codexWorker"))
          await p.find("option", startsWith("cloud-runner"))
        },
      },
      {
        id: "new-chatgpt-none",
        title: { en: "No eligible worker", zh: "没有合适的工作节点" },
        account: "dev",
        play: async (p) => {
          await p.click("button", p.t("providers.addProvider"))
          await p.find("dialog", p.t("providers.form.newTitle"))
          await newCodex(p, "codex_chatgpt")
          await p.findText(p.t("providers.form.codexWorkerNone"))
        },
      },
      {
        id: "new-opencode",
        title: { en: "opencode unavailable", zh: "opencode 暂不可用" },
        play: async (p) => {
          await openNew(p)
          await p.click("radio", p.t("providers.form.agents.opencode"))
          await p.findText(p.t("providers.form.agentUnavailable", { agent: "opencode" }))
        },
      },
      {
        id: "new-invalid",
        title: { en: "Validation errors", zh: "校验错误" },
        play: async (p) => {
          await openNew(p)
          await tourProviderRules(p)
          await p.type("textbox", p.t("common.name"), "Anthropic")
          await p.type("textbox", p.t("providers.form.baseUrl"), "https://user@llm.example.com")
          await p.click("button", p.t("providers.form.addVariable"))
          await p.type("textbox", p.t("providers.form.variableNameFor", { n: 1 }), "1X")
          await p.type("textbox", p.t("providers.form.maxSessions"), "-1")
          await p.click("button", p.t("common.create"))
          await p.findText(p.t("validation.providerNameTaken", { name: "Anthropic" }))
          await p.findText(p.t("validation.baseUrlUserInfo"))
          await p.findText(p.t("validation.keyRequired"))
          await p.findText(p.t("validation.envNamePattern"))
          await p.findText(p.t("validation.envValueRequired"))
          await p.findText(p.tp("validation.maxSessionsRange"))
        },
      },
      {
        id: "new-vars-full",
        title: { en: "Variable limit", zh: "变量数达到上限" },
        play: async (p) => {
          await openNew(p)
          const add = await p.find("button", p.t("providers.form.addVariable"))
          await p.step("add 64 variables", async () => {
            // Each click adds to the rows the last render saw, so wait for a render between them.
            for (let i = 0; i < 64 && !(add as HTMLButtonElement).disabled; i++) {
              add.click()
              await new Promise((resolve) => setTimeout(resolve, 30))
            }
          })
          await p.until("Add variable to turn disabled", () => (add as HTMLButtonElement).disabled)
          reveal(add)
        },
      },
      {
        id: "edit-api",
        title: { en: "Edit API endpoint", zh: "编辑 API 端点" },
        play: async (p) => {
          await openEdit(p, "Anthropic")
          await p.findText(p.t("providers.form.keyKeepHint"))
        },
      },
      {
        id: "edit-vars",
        title: { en: "Stored variables", zh: "已存储的变量" },
        play: async (p) => {
          await openEdit(p, "Team proxy")
          await p.click("button", p.t("providers.form.emptyValueFor", { n: 1 }))
          await placeholder(p, p.t("providers.form.variableValueFor", { n: 1 }), p.t("providers.form.emptyValuePlaceholder"))
        },
      },
      {
        id: "edit-empty-stored",
        title: { en: "Stored empty value", zh: "已存储的空值" },
        play: async (p) => {
          const dialog = await openEdit(p, "Team proxy")
          await p.click("button", p.t("providers.form.emptyValueFor", { n: 1 }))
          await p.click("button", p.t("common.save"), { within: dialog })
          await p.until("the dialog to close", () => !dialog.isConnected)
          await openEdit(p, "Team proxy")
          await placeholder(p, p.t("providers.form.variableValueFor", { n: 1 }), p.t("providers.form.valueStoredEmpty"))
        },
      },
      {
        id: "edit-oauth",
        title: { en: "Edit OAuth token", zh: "编辑 OAuth 令牌" },
        play: async (p) => {
          await openEdit(p, "Claude Max")
          await p.findText(p.t("providers.form.tokenKeepHint"))
        },
      },
      {
        id: "edit-switch",
        title: { en: "Switch credential", zh: "切换凭据" },
        play: async (p) => {
          // First the other way: an API endpoint switched to a token.
          const dialog = await openEdit(p, "Anthropic")
          await p.click("radio", startsWith(p.t("providers.form.credentials.oauth")))
          await p.findText(p.t("providers.form.tokenSwitchHint"))
          await p.click("button", p.t("common.cancel"), { within: dialog })
          await p.until("the dialog to close", () => !dialog.isConnected)
          await openEdit(p, "Claude Max")
          await p.click("radio", startsWith(p.t("providers.form.credentials.api")))
          await p.findText(p.t("providers.form.keySwitchHint"))
        },
      },
      {
        id: "edit-unreadable",
        title: { en: "Re-enter secrets", zh: "重新输入密钥" },
        play: async (p) => {
          await p.click("button", p.t("providers.reenterSecrets"))
          await p.find("dialog", p.t("providers.form.editTitle", { name: "Legacy key" }))
          await p.findText(p.t("providers.form.keyReenterHint"))
        },
      },
      {
        id: "edit-codex-key",
        title: { en: "Edit Codex key", zh: "编辑 Codex key" },
        play: async (p) => {
          await openEdit(p, "OpenAI API")
          await p.findText(p.t("providers.form.codexKeyHelp"))
        },
      },
      {
        id: "edit-chatgpt",
        title: { en: "Edit ChatGPT login", zh: "编辑 ChatGPT 登录" },
        play: async (p) => {
          await openEdit(p, "ChatGPT Pro")
          await p.findText(p.t("providers.form.codexWorkerFixedHelp"))
        },
      },
    ],
  },
  {
    id: "providers.login",
    category: "providers",
    title: { en: "ChatGPT login", zh: "ChatGPT 登录" },
    description: {
      en: "The ChatGPT account row and the login and logout dialogs, from showing the code to success, cancellation and refusals.",
      zh: "ChatGPT 账号行和登录、登出对话框：显示代码、成功、取消和各种拒绝。",
    },
    route: "/devices#providers",
    keys: [
      "providers.account.logging_in",
      "providers.account.showCode",
      "providers.account.showCodeFor",
      "providers.account.cancelLogin",
      "providers.account.cancelLoginFor",
      "providers.account.not_logged_in",
      "providers.account.login",
      "providers.account.loginFor",
      "providers.account.logoutFor",
      "providers.offers.noneChatgpt",
      "providers.codexBoundTo",
      "providers.login.title",
      "providers.login.description",
      "providers.login.starting",
      "providers.login.steps",
      "providers.login.code",
      "providers.login.copyCode",
      "providers.login.expiresIn",
      "providers.login.waiting",
      "providers.login.closeCancels",
      "providers.login.cancel",
      "providers.login.canceled",
      "providers.login.succeededAs",
      "providers.login.done",
      "providers.login.refused.offline",
      "providers.login.refused.notInstalled",
      "providers.logout.title",
      "providers.logout.description",
      "providers.logout.confirm",
      "providers.logout.refused.unreachable",
      "providers.logout.refused.sessions",
      "providers.login.failedReason",
      "providers.login.expired",
    ],
    subStates: [
      {
        id: "logging-in",
        title: { en: "Logging in", zh: "正在登录" },
        presets: ["codexlogin"],
      },
      {
        id: "code",
        title: { en: "Code shown", zh: "显示代码" },
        presets: ["codexlogin"],
        play: showCode,
      },
      {
        id: "canceled",
        title: { en: "Login canceled", zh: "登录已取消" },
        presets: ["codexlogin"],
        play: async (p) => {
          await showCode(p)
          await p.click("button", p.t("providers.login.cancel"))
          await p.findText(p.t("providers.login.canceled"))
        },
      },
      {
        id: "countdown",
        title: { en: "Code's last minute", zh: "代码的最后一分钟" },
        presets: ["codexlogin", "codexlogin-short"],
        play: async (p) => {
          await showCode(p)
          const dialog = await p.find("dialog", p.t("providers.login.title"))
          // The code lasts 65 seconds: its countdown turns amber below a minute.
          await p.until("the countdown's last minute", () => /(^|\D)0:[0-5]\d(\D|$)/.test(dialog.textContent ?? ""), 20_000)
        },
      },
      {
        id: "expired",
        title: { en: "Code expired", zh: "代码已过期" },
        presets: ["codexlogin", "codexlogin-expire"],
        play: async (p) => {
          await p.click("button", p.t("providers.account.showCodeFor", { name: "ChatGPT Pro" }))
          await p.find("dialog", p.t("providers.login.title"))
          await p.findText(p.t("providers.login.expired"), { timeout: 20_000 })
        },
      },
      {
        id: "failed",
        title: { en: "Login failed", zh: "登录失败" },
        presets: ["codexlogin-fail"],
        play: async (p) => {
          await logOut(p)
          await p.click("button", p.t("providers.account.loginFor", { name: "ChatGPT Pro" }))
          await p.find("dialog", p.t("providers.login.title"))
          await p.findText(p.t("providers.login.failedReason", { reason: "the bound worker disconnected" }), { timeout: 20_000 })
        },
      },
      {
        id: "logout-sessions",
        title: { en: "Logout refused: sessions running", zh: "登出被拒：有会话在运行" },
        presets: ["team", "codexlease"],
        play: async (p) => {
          await p.click("button", p.t("providers.account.logoutFor", { name: "ChatGPT Pro" }))
          const dialog = await p.find("dialog", p.t("providers.logout.title"))
          await p.click("button", p.t("providers.logout.confirm"), { within: dialog })
          await p.findText(p.t("providers.logout.refused.sessions"))
        },
      },
      {
        id: "logout",
        title: { en: "Log out confirmation", zh: "登出确认" },
        play: async (p) => {
          await p.click("button", p.t("providers.account.logoutFor", { name: "ChatGPT Pro" }))
          await p.find("dialog", p.t("providers.logout.title"))
        },
      },
      {
        id: "logged-out",
        title: { en: "Not logged in", zh: "未登录" },
        play: logOut,
      },
      {
        id: "success",
        title: { en: "Login succeeded", zh: "登录成功" },
        play: async (p) => {
          await logOut(p)
          await p.click("button", p.t("providers.account.loginFor", { name: "ChatGPT Pro" }))
          await p.find("dialog", p.t("providers.login.title"))
          await p.findText(p.t("providers.login.steps"))
          await p.findText(p.t("providers.login.succeededAs", { email: "eric@example.com" }), { timeout: 40_000 })
        },
      },
      {
        id: "refused-offline",
        title: { en: "Worker offline", zh: "工作节点离线" },
        play: async (p) => {
          await logOut(p)
          await deleteDevboxWorker(p)
          await p.click("button", p.t("providers.account.loginFor", { name: "ChatGPT Pro" }))
          await p.findText(p.t("providers.login.refused.offline", { worker: "worker-devbox" }))
        },
      },
      {
        id: "logout-unreachable",
        title: { en: "Logout unanswered", zh: "登出无应答" },
        play: async (p) => {
          await deleteDevboxWorker(p)
          await p.click("button", p.t("providers.account.logoutFor", { name: "ChatGPT Pro" }))
          const dialog = await p.find("dialog", p.t("providers.logout.title"))
          await p.click("button", p.t("providers.logout.confirm"), { within: dialog })
          await p.findText(p.t("providers.logout.refused.unreachable", { worker: "worker-devbox" }))
        },
      },
      {
        id: "refused-not-installed",
        title: { en: "Codex not installed", zh: "未安装 Codex" },
        play: async (p) => {
          const dialog = await openNew(p)
          await newCodex(p, "codex_chatgpt")
          await p.type("textbox", p.t("common.name"), "Runner login")
          await p.click("combobox", p.t("providers.form.codexWorker"))
          // Radix's Select picks an option on a real pointer up; Enter picks it too.
          await p.press("Enter", await p.find("option", startsWith("cloud-runner")))
          await p.click("button", p.t("common.create"), { within: dialog })
          await p.until("the dialog to close", () => !dialog.isConnected)
          await p.click("button", p.t("providers.account.loginFor", { name: "Runner login" }))
          await p.findText(p.t("providers.login.refused.notInstalled", { worker: "cloud-runner" }))
        },
      },
    ],
  },
]
