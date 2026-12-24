// The name a session's agent goes by in the sentences that talk to it or
// about it ("Told Claude: …", "Codex has a question"), and its product's
// name in those about the program ("… has Codex installed"). No sentence
// has either written in: each takes it as `{{agent}}` or `{{product}}`,
// from here.

import type { AgentKind } from "@/api/types"
import { i18n } from "@/i18n/i18n"

/** The short name of an agent kind ("Claude", "Codex"), for a sentence's `{{agent}}`. */
export const agentName = (agent: AgentKind): string => i18n.t(`agentNames.${agent}`)

/**
 * The product name of an agent kind ("Claude Code", "Codex"), for a
 * sentence's `{{product}}`: where the sentence is about the program a
 * worker installs and runs rather than the agent the session talks to.
 */
export const agentProductName = (agent: AgentKind): string => i18n.t(`devices.agents.names.${agent}`)
