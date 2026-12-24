import { describe, expect, it } from "vitest"

import { AGENT_KINDS } from "@/lib/agents"

import { en } from "./locales/en"
import { zhCN } from "./locales/zh-CN"

type Tree = { readonly [key: string]: string | Tree }

/** Every key path with its text, e.g. "session.unsaved". */
function flatten(tree: Tree, prefix = ""): Map<string, string> {
  const out = new Map<string, string>()
  for (const [key, value] of Object.entries(tree)) {
    const path = prefix ? `${prefix}.${key}` : key
    if (typeof value === "string") out.set(path, value)
    else for (const [k, v] of flatten(value, path)) out.set(k, v)
  }
  return out
}

/**
 * Texts that name a product rather than the session's agent, so they keep
 * its name: the agents as products (installing them, their chips), their
 * providers and logins, an agent's own settings, a Codex thread or item.
 * A text that talks to or about the session's agent takes `{{agent}}`
 * instead and doesn't belong here.
 */
const productTexts = new Set([
  // The short names themselves, which `{{agent}}` takes.
  "agentNames.claude_code",
  "agentNames.codex",
  // The agents as products a worker installs (`devices.agents.names.*` is
  // also what a sentence's `{{product}}` takes).
  "devices.agents.names.claude_code",
  "devices.agents.names.codex",
  "devices.agents.uninstallBody",
  "models.kinds.claude_code",
  "models.kinds.codex",
  "models.noModelsHint",
  "models.noModelsReason",
  "memory.import.chooseDescription",
  "memory.import.failure.notGitRepository",
  "memory.import.failure.nativeDirectoryMissing",
  // Providers, their credentials and logins.
  "validation.codexWorkerRejected",
  "providers.account.needsLoginHint",
  "providers.offers.noneChatgpt",
  "providers.form.agents.claude_code",
  "providers.form.agents.codex",
  "providers.form.codexCredentialFixed",
  "providers.form.codexKeyHelp",
  "providers.form.codexWorkerHelp",
  "providers.form.codexWorkerNone",
  "providers.form.codexWorkerNotInstalled",
  "providers.form.tokenHelp",
  "providers.form.baseUrlPlaceholder",
  "providers.form.modelsHint",
  "providers.deleteInUse_one",
  "providers.deleteInUse_other",
  "providers.deleteInUseCodex_one",
  "providers.deleteInUseCodex_other",
  "providers.deleteDescriptionChatgpt",
  "providers.login.description",
  "providers.login.refused.notInstalled",
  "providers.logout.description",
  // An agent's own settings: its permission modes and when a change applies.
  "permissionMode.immediateNote",
  "permissionMode.codexModes.fullAccess.description",
  "permissionMode.codexModes.ask.description",
  "permissionMode.codexModes.autoReview.description",
  // A Codex agent's mark, its thread and Codex's own item types.
  "session.agents.codexMark",
  "session.agents.threadLost",
  "session.agentPage.codexMark",
  "session.agentPage.codexThreadLost",
  "session.readOnly.codexThreadLostLine",
  "session.codex.unknown",
])

const AGENT_NAME = /\b(Claude|Codex)\b/

describe("agent names in the catalogs", () => {
  const catalogs = [flatten(en), flatten(zhCN)]

  it("are written into no sentence: one about the session's agent takes {{agent}}", () => {
    const written = new Set<string>()
    for (const catalog of catalogs) {
      for (const [key, text] of catalog) if (AGENT_NAME.test(text) && !productTexts.has(key)) written.add(key)
    }
    expect([...written].sort()).toEqual([])
  })

  it("are needed for each listed product text", () => {
    const stale = [...productTexts].filter((key) => !catalogs.some((catalog) => AGENT_NAME.test(catalog.get(key) ?? "")))
    expect(stale).toEqual([])
  })

  it("give each agent kind one short name", () => {
    expect(Object.keys(en.agentNames).sort()).toEqual([...AGENT_KINDS].sort())
    expect(Object.keys(zhCN.agentNames).sort()).toEqual([...AGENT_KINDS].sort())
  })
})
