// The mock's presets: the `?mock=` modes that add demo data or change how
// the mock server behaves for one page load. The states panel's scenarios
// name the presets they need; a new preset is one more entry here.

import { manyIssues, teamIssues } from "@/mock/issues"
import { edgeLedgers, stressLedgers } from "@/mock/ledger"
import { memoryEdges } from "@/mock/memory"

import type { MockBackendOptions } from "./backend"
import { addAttachmentsDemo } from "./attachments-demo"
import { addDraftDemo, addOfflineDraftDemo, busyDraftTerminal, draftTerminal, fullDraftTerminals, offlineDraftTerminal } from "./drafts-demo"
import { addApprovalsDemo, addNotesDemo, addSettingsDemo, addStepErrorsDemo, addTurnErrorsDemo, addViewFullDemo } from "./conversation-seeds"
import {
  addAgentEdgesDemo,
  addProvidersDemo,
  enrollBehaviors,
  failingCodexLogins,
  failingUpdates,
  leaseCodexAgent,
  unansweredCodexLogins,
} from "./devices-demo"
import { addLedgerStatesDemo, showLedgerErrorsOnly } from "./ledger-states"
import { addNotificationsDemo, laterNotification } from "./notifications-demo"
import { seededItemCount } from "./library"
import { addLongTextDemo, addSharedDemo, turnLedgerOff } from "./projects-demo"
import { addCacheEdges, addQueueEdges } from "./session-edges"
import {
  addAgentsDemo,
  addArchivedDemo,
  addCacheDemo,
  addCodexMainDemo,
  addListenDemo,
  addMachinesDemo,
  addManySessionsDemo,
  addModelWindows,
  addQueueDemo,
  addRemoteDemo,
  addSameNameModels,
  addTeamDemo,
  addUnreadDemo,
  addWorkerDemo,
  forgetDisplayName,
  holdModelReports,
  MOCK_CODEX_CHATGPT_ID,
  offerNoModels,
  refuseSwitches,
  removeAgents,
  takeWorkersOffline,
  type MockState,
} from "./state"
import { busyTerminal, fullTerminals, oneTerminal, severalTerminals } from "./terminals-demo"
import { addWorkspacesDemo } from "./workspaces-demo"

export interface MockPreset {
  /** Changes the state this page load starts from. */
  apply?: (state: MockState, now: number) => void
  /** Options of the mock server for this page load. */
  options?: (now: number) => Partial<MockBackendOptions>
}

/**
 * Every preset by its `?mock=` name, applied in this order (so `noagents`
 * runs before `agents` adds its workers, and `storagefull` wins over
 * `storagehigh`). `fresh` and `reset` are not presets: they choose the
 * state the presets apply to (see `index.ts`).
 */
export const MOCK_PRESETS = {
  nooidc: { options: () => ({ oidc: false }) },
  queue: { apply: (state, now) => (addQueueDemo(state, now), addQueueEdges(state, now)) },
  worker: { apply: addWorkerDemo },
  noagents: { apply: (state) => removeAgents(state) },
  workersoffline: { apply: takeWorkersOffline },
  modelsreporting: { apply: (state) => holdModelReports(state) },
  nooffers: { apply: (state) => offerNoModels(state) },
  samenames: { apply: addSameNameModels },
  fable: { apply: (state, now) => addModelWindows(state, now) },
  fablereset: { apply: (state, now) => addModelWindows(state, now, { utilization: 0.97, resetsAtUnixMs: now - 2 * 3_600_000 }) },
  agents: {
    apply: (state, now) => {
      addAgentsDemo(state, now)
      addAgentEdgesDemo(state, now)
    },
  },
  listen: { apply: addListenDemo },
  // After listen: it names lab-nas's OS user too.
  machines: { apply: addMachinesDemo },
  many: { apply: addManySessionsDemo },
  archived: { apply: addArchivedDemo },
  unread: { apply: addUnreadDemo },
  cache: { apply: (state, now) => (addCacheDemo(state, now), addCacheEdges(state, now)) },
  remote: { apply: addRemoteDemo },
  team: { apply: addTeamDemo, options: (now) => ({ issues: teamIssues(now) }) },
  codexmain: { apply: addCodexMainDemo },
  settings: { apply: addSettingsDemo },
  switchrefused: { apply: refuseSwitches },
  release: { options: () => ({ serverVersion: "v0.2.0" }) },
  codexlogin: { options: () => ({ codexLoginsLeft: [MOCK_CODEX_CHATGPT_ID] }) },
  stress: { options: (now) => ({ ledgers: stressLedgers(now), largeSnapshotChange: true }) },
  ledgerstates: { apply: addLedgerStatesDemo },
  ledgererrors: { apply: showLedgerErrorsOnly },
  storagehigh: { options: () => ({ storageFill: "high" }) },
  storagefull: { options: () => ({ storageFill: "full" }) },
  notes: { apply: addNotesDemo },
  approvals: { apply: addApprovalsDemo },
  turnerrors: { apply: addTurnErrorsDemo },
  steperrors: { apply: addStepErrorsDemo },
  // Session streams drop as the states panel's stream switch says (index.ts).
  streamdrop: {},
  streamdown: {},
  viewfull: { apply: addViewFullDemo },
  providers: { apply: addProvidersDemo },
  codexlease: { apply: leaseCodexAgent },
  "codexlogin-fail": { options: () => ({ codexLoginTiming: failingCodexLogins }) },
  "codexlogin-short": { options: () => ({ codexLoginTiming: unansweredCodexLogins(65_000) }) },
  "codexlogin-expire": { options: () => ({ codexLoginTiming: unansweredCodexLogins(6_000) }) },
  updatefail: { options: () => ({ updateTiming: failingUpdates }) },
  join: { options: () => ({ enrollBehavior: enrollBehaviors.join }) },
  joinoffline: { options: () => ({ enrollBehavior: enrollBehaviors.joinoffline }) },
  shortlink: { options: () => ({ enrollBehavior: enrollBehaviors.shortlink }) },
  workspaces: { apply: addWorkspacesDemo },
  shared: { apply: addSharedDemo },
  longtext: { apply: addLongTextDemo },
  ledgeroff: { apply: turnLedgerOff },
  ledgeredges: { options: (now) => ({ ledgers: edgeLedgers(now) }) },
  memoryedges: { options: memoryEdges },
  manyissues: { options: (now) => ({ issues: manyIssues(now) }) },
  manyitems: { options: () => ({ manyItems: true }) },
  itemsfull: { options: () => ({ maxItems: seededItemCount() }) },
  attachments: { apply: addAttachmentsDemo, options: () => ({ attachmentsDemo: true }) },
  oldaccount: { apply: forgetDisplayName },
  notifications: { apply: addNotificationsDemo },
  notifylater: { options: laterNotification },
  // Terminals (terminals-demo.ts); CreateTerminal fails on the device or never answers.
  terminal: { options: () => ({ terminalSeeds: oneTerminal() }) },
  terminals: { options: () => ({ terminalSeeds: severalTerminals() }) },
  terminalsfull: { options: () => ({ terminalSeeds: fullTerminals() }) },
  terminalbusy: { options: () => ({ terminalSeeds: busyTerminal() }) },
  terminalfail: { options: () => ({ terminalStart: "fail" as const }) },
  terminalhang: { options: () => ({ terminalStart: "hang" as const }) },
  // circus's draft (drafts-demo.ts): the new session page finds it with a terminal, at devbox.
  draft: { apply: addDraftDemo, options: () => ({ terminalSeeds: draftTerminal() }) },
  draftbusy: { apply: addDraftDemo, options: () => ({ terminalSeeds: busyDraftTerminal() }) },
  draftfull: { apply: addDraftDemo, options: () => ({ terminalSeeds: fullDraftTerminals() }) },
  draftoffline: { apply: addOfflineDraftDemo, options: () => ({ terminalSeeds: offlineDraftTerminal() }) },
  // The devices' file searches (session-files.ts): no ripgrep, or never in time.
  nosearch: { options: () => ({ fileSearch: "unavailable" as const }) },
  searchtimeout: { options: () => ({ fileSearch: "timeout" as const }) },
  // Saving a device's file as an attachment (session-files.ts): too large, changed while read, the device busy.
  saveslow: { options: () => ({ fileSave: "slow" as const }) },
  savetoolarge: { options: () => ({ fileSave: "tooLarge" as const }) },
  savechanged: { options: () => ({ fileSave: "changed" as const }) },
  savebusy: { options: () => ({ fileSave: "busy" as const }) },
  // The sessions' repositories (session-git-demo.ts): nothing changed, none, a merge or a rebase under
  // way, a detached head, no upstream, ahead and behind, past what a status lists, in a subdirectory.
  gitclean: { options: () => ({ gitMode: "clean" as const }) },
  gitnone: { options: () => ({ gitMode: "none" as const }) },
  gitmerge: { options: () => ({ gitMode: "merge" as const }) },
  gitrebase: { options: () => ({ gitMode: "rebase" as const }) },
  gitdetached: { options: () => ({ gitMode: "detached" as const }) },
  gitnoupstream: { options: () => ({ gitMode: "noUpstream" as const }) },
  gitdiverged: { options: () => ({ gitMode: "diverged" as const }) },
  gitmany: { options: () => ({ gitMode: "many" as const }) },
  gitsubdir: { options: () => ({ gitMode: "subdirectory" as const }) },
  // Their reads (session-git.ts): slow, failing, no git on the devices, refused by Git (the repositories another user's).
  gitslow: { options: () => ({ gitReads: "slow" as const }) },
  gitfail: { options: () => ({ gitReads: "fail" as const }) },
  nogit: { options: () => ({ gitReads: "noGit" as const }) },
  gitunsafe: { options: () => ({ gitReads: "unsafe" as const }) },
} satisfies Record<string, MockPreset>

export type MockPresetName = keyof typeof MOCK_PRESETS

export const isMockPreset = (name: string): name is MockPresetName => Object.hasOwn(MOCK_PRESETS, name)

/** Applies the named presets to `state` and returns their options, in the table's order. */
export function applyPresets(names: ReadonlySet<string>, state: MockState, now: number): Partial<MockBackendOptions> {
  let options: Partial<MockBackendOptions> = {}
  for (const [name, preset] of Object.entries(MOCK_PRESETS) as [MockPresetName, MockPreset][]) {
    if (!names.has(name)) continue
    preset.apply?.(state, now)
    if (preset.options) options = { ...options, ...preset.options(now) }
  }
  return options
}
