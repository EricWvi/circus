// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from "vitest"

import type { OfferedModel, Worker, WorkerAgent, WorkerModels } from "@/api/types"

import {
  availableModels,
  effectiveModel,
  effortsFor,
  keptEffort,
  keptSpeed,
  newSessionModels,
  newSessionNoModelsReason,
  eligibleWorkers,
  loadSelection,
  modelName,
  noModelsReason,
  runningModelName,
  runsOtherModel,
  saveSelection,
  sessionEffort,
  speedsFor,
  startEffort,
} from "./models"

const agent = (fields: Partial<WorkerAgent> = {}): WorkerAgent => ({
  agent: "claude_code",
  state: "installed",
  installedVersion: "2.1.3",
  targetVersion: "2.1.3",
  error: "",
  downloadedBytes: 0,
  totalBytes: 0,
  wanted: true,
  wantedVersion: "2.1.3",
  reportedAtUnixMs: 1,
  providerId: "",
  ...fields,
})

const worker = (name: string, providerId: string, fields: Partial<Worker> = {}) => ({
  workerId: `w-${name}`,
  localDevices: [] as string[],
  agents: [agent({ providerId })],
  ...fields,
})

const offered = (modelId: string, displayName = "", fields: Partial<OfferedModel> = {}): OfferedModel => ({
  modelId,
  displayName,
  supportedEfforts: [],
  defaultEffort: "",
  supportedSpeeds: [],
  isDefault: false,
  ...fields,
})

/** What `workerId` offers with a provider: these model ids, reported at `at`. */
const entry = (workerId: string, ids: string[], at = 1): WorkerModels => ({
  workerId,
  agentVersion: "2.1.3",
  reportedAtUnixMs: at,
  models: ids.map((id) => offered(id)),
})

const ids = (models: readonly OfferedModel[]) => models.map((m) => m.modelId)

// What each worker offers with the provider its agent uses. cloud's older
// CLI resolves fable to an older model than c's with the same provider.
const providers = [
  {
    providerId: "anthropic",
    workerModels: [
      entry("w-a", ["claude-fable-5-2", "claude-opus-5-5", "claude-sonnet-5-5", "claude-haiku-5-5"]),
      entry("w-c", ["claude-fable-5-2", "claude-opus-5-5", "claude-sonnet-5-5", "claude-haiku-5-5"]),
      entry("w-cloud", ["claude-fable-5-1", "claude-opus-5-5", "claude-sonnet-5-5", "claude-haiku-5-5"]),
    ],
  },
  {
    providerId: "legacy",
    workerModels: [
      entry("w-e", ["claude-fable-5-2", "legacy-opus"]),
      entry("w-f", ["claude-fable-5-2", "legacy-opus", "claude-sonnet-5-5"]),
      entry("w-old", ["claude-fable-5-2", "legacy-opus", "claude-sonnet-5-5", "claude-haiku-5-5"]),
    ],
  },
  {
    providerId: "proxy",
    workerModels: [
      entry("w-b", ["proxy-fable", "claude-opus-5-5", "proxy-sonnet"]),
      entry("w-devbox", ["proxy-fable", "claude-opus-5-5", "proxy-sonnet", "proxy-haiku"]),
    ],
  },
]

describe("the models a session can choose", () => {
  it("are what the worker on the location's machine offers first, then the other workers', for remote mode", () => {
    const workers = [
      worker("cloud", "anthropic"),
      worker("devbox", "proxy", { localDevices: ["devbox"] }),
      worker("old", "legacy"),
    ]
    expect(eligibleWorkers(workers, "devbox").map((w) => w.workerId)).toEqual(["w-devbox", "w-cloud", "w-old"])
    // devbox's own order first (the default is its first), then the rest
    // in the providers' order, each model id once.
    expect(ids(availableModels(workers, providers, "devbox"))).toEqual([
      "proxy-fable",
      "claude-opus-5-5",
      "proxy-sonnet",
      "proxy-haiku",
      "claude-fable-5-1",
      "claude-sonnet-5-5",
      "claude-haiku-5-5",
      "claude-fable-5-2",
      "legacy-opus",
    ])
  })

  it("are the offered models, with their names and efforts", () => {
    const sol = offered("gpt-6.2-sol", "GPT-6.2 Sol", { supportedEfforts: ["low", "high"], defaultEffort: "low", isDefault: true })
    const codex = [{ providerId: "chatgpt", workerModels: [{ ...entry("w-a", []), models: [sol] }] }]
    const a = worker("a", "", { agents: [agent({ agent: "codex", providerId: "chatgpt" })] })
    expect(availableModels([a], codex, "builder", { agent: "codex" })).toEqual([sol])
    // Claude Code's providers don't count for Codex, nor Codex's for Claude Code.
    expect(availableModels([a], [...codex, ...providers], "builder")).toEqual([])
  })

  it("are distinct by model id across workers and providers, the first offer's name kept", () => {
    const workers = [worker("x", "one"), worker("y", "two")]
    const list = [
      { providerId: "one", workerModels: [{ ...entry("w-x", []), models: [offered("claude-opus-5-5", "Opus 5.5")] }] },
      {
        providerId: "two",
        workerModels: [{ ...entry("w-y", []), models: [offered("claude-opus-5-5", "Opus"), offered("claude-haiku-5-5")] }],
      },
    ]
    expect(availableModels(workers, list, "builder")).toEqual([offered("claude-opus-5-5", "Opus 5.5"), offered("claude-haiku-5-5")])
  })

  it("are the other workers' when the location's own worker has no provider or lacks the agent", () => {
    const others = [worker("cloud", "anthropic")]
    const cloud = ["claude-fable-5-1", "claude-opus-5-5", "claude-sonnet-5-5", "claude-haiku-5-5"]
    expect(ids(availableModels([worker("win", "", { localDevices: ["win"] }), ...others], providers, "win"))).toEqual(cloud)
    const notInstalled = worker("devbox", "proxy", {
      localDevices: ["devbox"],
      agents: [agent({ providerId: "proxy", state: "not_installed" })],
    })
    expect(eligibleWorkers([notInstalled, ...others], "devbox").map((w) => w.workerId)).toEqual(["w-cloud"])
    expect(ids(availableModels([notInstalled, ...others], providers, "devbox"))).toEqual(cloud)
  })

  it("are only what the machine's worker offers for a session in local mode, whatever it has installed", () => {
    const local = worker("devbox", "proxy", { localDevices: ["devbox"], agents: [agent({ providerId: "proxy", state: "outdated" })] })
    const workers = [worker("cloud", "anthropic"), local]
    expect(ids(availableModels(workers, providers, "devbox", { local: true }))).toEqual([
      "proxy-fable",
      "claude-opus-5-5",
      "proxy-sonnet",
      "proxy-haiku",
    ])
    // Not what another worker offers with the same provider (devbox offers proxy-haiku, b doesn't).
    const b = worker("b", "proxy", { localDevices: ["builder"] })
    expect(ids(availableModels([local, b], providers, "builder", { local: true }))).toEqual(["proxy-fable", "claude-opus-5-5", "proxy-sonnet"])
    // Its worker lost its provider (or left): nothing to choose.
    expect(availableModels([worker("cloud", "anthropic"), worker("devbox", "", { localDevices: ["devbox"] })], providers, "devbox", { local: true })).toEqual([])
    expect(availableModels([worker("cloud", "anthropic")], providers, "devbox", { local: true })).toEqual([])
  })

  it("are none when no worker has the agent installed and a provider", () => {
    expect(availableModels([worker("win", "", { localDevices: ["win"] }), worker("other", "")], providers, "win")).toEqual([])
  })

  it("are those of every worker with the agent installed and a provider, distinct, in the providers' order", () => {
    const workers = [
      worker("b", "proxy"),
      worker("a", "anthropic"),
      worker("c", "anthropic"),
      // No provider, not installed (at its target version), or another machine's: left out.
      worker("d", ""),
      worker("e", "legacy", { agents: [agent({ providerId: "legacy", state: "outdated" })] }),
      worker("f", "legacy", { localDevices: ["other"] }),
    ]
    expect(eligibleWorkers(workers, "builder").map((w) => w.workerId)).toEqual(["w-b", "w-a", "w-c", "w-f"])
    expect(ids(availableModels(workers, providers, "builder"))).toEqual([
      "claude-fable-5-2",
      "claude-opus-5-5",
      "claude-sonnet-5-5",
      "claude-haiku-5-5",
      "legacy-opus",
      "proxy-fable",
      "proxy-sonnet",
    ])
  })

  it("are only what the lease's worker offers with the lease's provider while the session holds a lease", () => {
    const workers = [worker("a", "anthropic"), worker("b", "proxy"), worker("devbox", "proxy")]
    expect(ids(availableModels(workers, providers, "builder", { lease: { providerId: "proxy", workerId: "w-b" } }))).toEqual([
      "proxy-fable",
      "claude-opus-5-5",
      "proxy-sonnet",
    ])
    // The same provider on another worker (another CLI version) offers more.
    expect(ids(availableModels(workers, providers, "builder", { lease: { providerId: "proxy", workerId: "w-devbox" } }))).toContain(
      "proxy-haiku",
    )
    // Also a provider no eligible worker uses now (chosen anew since the lease was taken).
    expect(ids(availableModels(workers, providers, "builder", { lease: { providerId: "legacy", workerId: "w-e" } }))).toEqual([
      "claude-fable-5-2",
      "legacy-opus",
    ])
    // A lease whose worker reported nothing for the provider (any more): none.
    expect(availableModels(workers, providers, "builder", { lease: { providerId: "proxy", workerId: "w-a" } })).toEqual([])
  })

  it("leave out what a worker hasn't reported, and providers the list doesn't have (deleted since)", () => {
    // w-g uses anthropic, but has no entry of its own: another worker's doesn't count for it.
    expect(availableModels([worker("g", "anthropic", { localDevices: ["builder"] })], providers, "builder")).toEqual([])
    expect(availableModels([worker("g", "anthropic", { localDevices: ["builder"] })], providers, "builder", { local: true })).toEqual([])
    expect(availableModels([worker("a", "gone")], providers, "builder")).toEqual([])
  })
})

describe("the effort", () => {
  it("reads a level this client doesn't know as the start effort", () => {
    expect(sessionEffort("xhigh")).toBe("xhigh")
    expect(sessionEffort("")).toBe("medium")
    // Codex's levels are known too.
    expect(sessionEffort("ultra")).toBe("ultra")
    expect(sessionEffort("minimal")).toBe("minimal")
    expect(sessionEffort("turbo")).toBe("medium")
  })
})

describe("the efforts of a kind and model", () => {
  it("are those the model's worker reported, in its kind's order, without one the kind doesn't have", () => {
    expect(effortsFor("claude_code", offered("claude-opus-5-5", "", { supportedEfforts: ["max", "low", "high"] }))).toEqual(["low", "high", "max"])
    // Codex-only names aren't Claude Code's.
    expect(effortsFor("claude_code", offered("claude-x", "", { supportedEfforts: ["minimal", "medium"] }))).toEqual(["medium"])
    // In Codex's order, without one this client has no name for.
    expect(effortsFor("codex", offered("gpt-x", "", { supportedEfforts: ["high", "low", "warp", "minimal"] }))).toEqual(["minimal", "low", "high"])
  })

  it("are none for a model that reported none, and every one of the kind's for a model not offered", () => {
    expect(effortsFor("claude_code", offered("claude-haiku-5-5"))).toEqual([])
    expect(effortsFor("codex", offered("gpt-x"))).toEqual([])
    expect(effortsFor("claude_code", undefined)).toEqual(["low", "medium", "high", "xhigh", "max"])
    expect(effortsFor("codex", undefined)).toEqual(["none", "minimal", "low", "medium", "high", "xhigh", "max", "ultra"])
  })
})

describe("the speeds of a kind and model", () => {
  it("are Standard and those the model's worker reported, in order", () => {
    expect(speedsFor("claude_code", offered("claude-opus-5-5", "", { supportedSpeeds: ["fast"] }))).toEqual(["standard", "fast"])
    expect(speedsFor("codex", offered("gpt-x", "", { supportedSpeeds: ["ultrafast", "flex", "fast"] }))).toEqual(["standard", "fast", "ultrafast"])
    expect(speedsFor("claude_code", offered("claude-sonnet-5-5"))).toEqual(["standard"])
  })

  it("are the kind's for a model not offered", () => {
    expect(speedsFor("claude_code", undefined)).toEqual(["standard", "fast"])
    expect(speedsFor("codex", undefined)).toEqual(["standard", "fast", "ultrafast"])
  })

  it("keep a chosen speed the model offers, else Standard", () => {
    const astra = offered("gpt-6.2-astra", "", { supportedSpeeds: ["fast", "ultrafast"] })
    const sol = offered("gpt-6.2-sol", "", { supportedSpeeds: ["fast"] })
    expect(keptSpeed("ultrafast", "codex", astra)).toBe("ultrafast")
    expect(keptSpeed("ultrafast", "codex", sol)).toBe("standard")
    expect(keptSpeed("fast", "codex", sol)).toBe("fast")
    expect(keptSpeed(undefined, "codex", astra)).toBe("standard")
    expect(keptSpeed("ultrafast", "claude_code", undefined)).toBe("standard")
  })
})

describe("the start effort", () => {
  const codex = (supportedEfforts: string[], defaultEffort: string) => offered("gpt-x", "", { supportedEfforts, defaultEffort })

  it("is medium for Claude Code, and a Codex model's catalog default", () => {
    expect(startEffort("claude_code", undefined)).toBe("medium")
    expect(startEffort("codex", codex(["low", "medium", "high"], "high"))).toBe("high")
  })

  it("is a Claude model's first effort when it doesn't offer medium, and medium for one without efforts", () => {
    expect(startEffort("claude_code", offered("claude-x", "", { supportedEfforts: ["high", "max"] }))).toBe("high")
    expect(startEffort("claude_code", offered("claude-haiku-5-5"))).toBe("medium")
  })

  it("is medium, else the first effort, when a Codex model's default isn't one of its efforts", () => {
    expect(startEffort("codex", codex(["low", "medium", "high"], ""))).toBe("medium")
    expect(startEffort("codex", codex(["low", "medium", "high"], "warp"))).toBe("medium")
    expect(startEffort("codex", codex(["low", "high"], "xhigh"))).toBe("low")
    // A model not offered: every Codex effort, medium among them.
    expect(startEffort("codex", undefined)).toBe("medium")
  })

  it("replaces a chosen effort the model doesn't take, or none chosen", () => {
    expect(keptEffort("low", "claude_code", undefined)).toBe("low")
    expect(keptEffort("ultra", "claude_code", undefined)).toBe("medium")
    expect(keptEffort(undefined, "codex", codex(["low", "high"], "high"))).toBe("high")
    expect(keptEffort("max", "codex", codex(["low", "high"], "high"))).toBe("high")
    expect(keptEffort("low", "codex", codex(["low", "high"], "high"))).toBe("low")
  })
})

describe("a new session's models", () => {
  const codexAgent = (providerId: string) => agent({ agent: "codex", installedVersion: "0.178.0", targetVersion: "0.178.0", providerId })
  const workers = [
    worker("a", "anthropic", { localDevices: ["mbp"] }),
    { ...worker("devbox", "proxy"), agents: [agent({ providerId: "proxy" }), codexAgent("chatgpt")] },
  ]
  const withCodex = [
    ...providers,
    { providerId: "chatgpt", workerModels: [{ ...entry("w-devbox", ["gpt-6.2-sol"]), models: [offered("gpt-6.2-sol", "GPT-6.2 Sol"), offered("claude-opus-5-5")] }] },
  ]

  it("are Claude Code's, then Codex's, each with its kind, a model both offer once as Claude Code's", () => {
    const models = newSessionModels(workers, withCodex, "mbp")
    expect(models.map((m) => [m.modelId, m.agent])).toEqual([
      ["claude-fable-5-2", "claude_code"],
      ["claude-opus-5-5", "claude_code"],
      ["claude-sonnet-5-5", "claude_code"],
      ["claude-haiku-5-5", "claude_code"],
      ["proxy-fable", "claude_code"],
      ["proxy-sonnet", "claude_code"],
      ["proxy-haiku", "claude_code"],
      ["gpt-6.2-sol", "codex"],
    ])
  })

  it("say why there are none by the kind closest to offering one", () => {
    const offline = workers.map((w) => ({ ...w, online: false }))
    expect(newSessionNoModelsReason(offline, withCodex, "mbp")).toBe("offline")
    const reporting = workers.map((w) => ({ ...w, online: true }))
    expect(newSessionNoModelsReason(reporting, [], "mbp")).toBe("reporting")
    expect(newSessionNoModelsReason([], [], "mbp")).toBe("setup")
  })
})

describe("the stored selection", () => {
  afterEach(() => {
    vi.restoreAllMocks()
    window.localStorage.clear()
  })

  it("round-trips through this browser's storage", () => {
    expect(loadSelection()).toEqual({ agent: "claude_code", model: "" })
    saveSelection({ agent: "claude_code", model: "claude-opus-5-5", effort: "high" })
    expect(loadSelection()).toEqual({ agent: "claude_code", model: "claude-opus-5-5", effort: "high" })
  })

  it("drops what it can't read", () => {
    window.localStorage.setItem("circus.modelSelection", "{")
    expect(loadSelection()).toEqual({ agent: "claude_code", model: "" })
    window.localStorage.setItem("circus.modelSelection", JSON.stringify({ agent: "opencode", model: 7, effort: "huge" }))
    expect(loadSelection()).toEqual({ agent: "claude_code", model: "" })
    // The default effort older pages kept: none chosen, the model's start effort applies.
    window.localStorage.setItem("circus.modelSelection", JSON.stringify({ agent: "claude_code", model: "claude-opus-5-5", effort: "" }))
    expect(loadSelection()).toEqual({ agent: "claude_code", model: "claude-opus-5-5" })
  })

  it("keeps a Codex model's kind and effort", () => {
    saveSelection({ agent: "codex", model: "gpt-6.2-sol", effort: "minimal" })
    expect(loadSelection()).toEqual({ agent: "codex", model: "gpt-6.2-sol", effort: "minimal" })
  })

  it("keeps a speed, and drops one it has no name for", () => {
    saveSelection({ agent: "codex", model: "gpt-6.2-astra", speed: "ultrafast" })
    expect(loadSelection()).toEqual({ agent: "codex", model: "gpt-6.2-astra", speed: "ultrafast" })
    window.localStorage.setItem("circus.modelSelection", JSON.stringify({ agent: "codex", model: "gpt-6.2-astra", speed: "flex" }))
    expect(loadSelection()).toEqual({ agent: "codex", model: "gpt-6.2-astra" })
  })

  it("works without storage", () => {
    // Blocked site data: the accessor itself throws.
    vi.spyOn(window, "localStorage", "get").mockImplementation(() => {
      throw new Error("blocked")
    })
    expect(() => saveSelection({ agent: "claude_code", model: "claude-opus-5-5", effort: "low" })).not.toThrow()
    expect(loadSelection()).toEqual({ agent: "claude_code", model: "" })
  })

  it("falls back to the first model offered when the stored one isn't", () => {
    const list = [offered("claude-fable-5-2"), offered("claude-opus-5-5")]
    expect(effectiveModel("claude-opus-5-5", list)).toBe("claude-opus-5-5")
    expect(effectiveModel("legacy-opus", list)).toBe("claude-fable-5-2")
    expect(effectiveModel("", [offered("claude-sonnet-5-5")])).toBe("claude-sonnet-5-5")
    expect(effectiveModel("claude-opus-5-5", [])).toBe("")
  })
})

describe("a model's name", () => {
  const reported = (at: number, ...models: [modelId: string, displayName: string][]) => ({
    workerModels: [{ ...entry("w-a", [], at), models: models.map(([id, name]) => offered(id, name)) }],
  })

  it("is the model id while no worker named it", () => {
    expect(modelName("claude-opus-5-5", [])).toEqual({ name: "claude-opus-5-5" })
    expect(modelName("proxy-opus", [reported(5, ["claude-sonnet-5-5", "Sonnet 5.5"])])).toEqual({ name: "proxy-opus" })
    // A worker offers it without a name.
    expect(modelName("proxy-opus", [reported(5, ["proxy-opus", ""])])).toEqual({ name: "proxy-opus" })
  })

  it("is the name a worker gave it, with the model id", () => {
    const list = [{ workerModels: [] }, reported(5, ["claude-opus-5-5", "Opus 5.5"])]
    expect(modelName("claude-opus-5-5", list)).toEqual({ name: "Opus 5.5", modelId: "claude-opus-5-5" })
  })

  it("is the newest report's when workers name it differently, whatever their order", () => {
    const old = reported(100, ["claude-opus-5-5", "Opus 5"])
    const newer = reported(200, ["claude-opus-5-5", "Opus 5.5"])
    // The newest report doesn't have it, or has no name for it: the older one that does counts.
    const newest = reported(300, ["claude-sonnet-5-5", "Sonnet 5.5"], ["claude-opus-5-5", ""])
    expect(modelName("claude-opus-5-5", [old, newer, newest]).name).toBe("Opus 5.5")
    expect(modelName("claude-opus-5-5", [newest, newer, old]).name).toBe("Opus 5.5")
    // On a tie the first in the list counts.
    expect(modelName("x", [reported(200, ["x", "A"]), reported(200, ["x", "B"])]).name).toBe("A")
  })
})

describe("the model the CLI runs", () => {
  const report = (model: string, selectedModel: string) => ({ model, selectedModel })

  it("differs from what the CLI was switched to when the ids differ", () => {
    expect(runsOtherModel(report("claude-opus-4-8", "claude-fable-5-2"))).toBe(true)
    expect(runsOtherModel(report("claude-fable-5-2", "claude-fable-5-2"))).toBe(false)
  })

  it("is compared with nothing when the CLI named no model or no selection", () => {
    expect(runsOtherModel(report("", "claude-fable-5-2"))).toBe(false)
    expect(runsOtherModel(report("claude-opus-4-8", ""))).toBe(false)
  })

  it("ignores context suffixes: a turn's replies leave it out, the end-of-turn report keeps it", () => {
    expect(runsOtherModel(report("claude-opus-5-5", "claude-opus-5-5[1m]"))).toBe(false)
    expect(runsOtherModel(report("claude-opus-5-5[1m]", "claude-opus-5-5[1m]"))).toBe(false)
    expect(runsOtherModel(report("claude-opus-4-8", "claude-opus-5-5[1m]"))).toBe(true)
    expect(runsOtherModel(report("claude-opus-4-8[1m]", "claude-opus-5-5[1m]"))).toBe(true)
  })

  it("is named as the selection while it runs the selection, else by its own id", () => {
    const named = [
      {
        workerModels: [
          { ...entry("w-a", []), models: [offered("claude-opus-5-5[1m]", "Opus 5.5 (1M context)"), offered("claude-opus-4-8", "Opus 4.8")] },
        ],
      },
    ]
    expect(runningModelName(report("claude-opus-5-5", "claude-opus-5-5[1m]"), named)).toEqual({
      name: "Opus 5.5 (1M context)",
      modelId: "claude-opus-5-5[1m]",
    })
    expect(runningModelName(report("claude-opus-4-8", "claude-opus-5-5[1m]"), named)).toEqual({
      name: "Opus 4.8",
      modelId: "claude-opus-4-8",
    })
    expect(runningModelName(report("claude-opus-5-5", ""), named)).toEqual({ name: "claude-opus-5-5" })
  })
})

describe("why a session has no model to choose", () => {
  const online = (w: ReturnType<typeof worker>, isOnline: boolean) => ({ ...w, online: isOnline })
  const unreported = [{ providerId: "anthropic", workerModels: [] as WorkerModels[] }]
  const reportedNone = [{ providerId: "anthropic", workerModels: [entry("w-a", []), entry("w-b", [])] }]

  it("is what to set up when no worker could run it", () => {
    expect(noModelsReason([online(worker("a", ""), true)], unreported, "builder")).toBe("setup")
    const notInstalled = online(worker("a", "anthropic", { agents: [agent({ providerId: "anthropic", state: "not_installed" })] }), true)
    expect(noModelsReason([notInstalled], unreported, "builder")).toBe("setup")
    expect(noModelsReason([], unreported, "builder")).toBe("setup")
  })

  it("is that the workers are offline when every one that could run it is", () => {
    const workers = [online(worker("a", "anthropic"), false), online(worker("b", "anthropic"), false)]
    expect(noModelsReason(workers, unreported, "builder")).toBe("offline")
  })

  it("is that the models are being reported while an online one hasn't reported", () => {
    const workers = [online(worker("a", "anthropic"), false), online(worker("b", "anthropic"), true)]
    expect(noModelsReason(workers, unreported, "builder")).toBe("reporting")
  })

  it("is that none is offered when every online one reported none", () => {
    const workers = [online(worker("a", "anthropic"), true), online(worker("b", "anthropic"), true)]
    expect(noModelsReason(workers, reportedNone, "builder")).toBe("none")
  })

  it("looks only at the lease's worker, or the machine's in local mode", () => {
    const workers = [online(worker("a", "anthropic"), false), online(worker("b", "anthropic", { localDevices: ["builder"] }), true)]
    const lease = { providerId: "anthropic", workerId: "w-a" }
    expect(noModelsReason(workers, reportedNone, "builder", { lease })).toBe("offline")
    expect(noModelsReason(workers, unreported, "builder", { lease: { ...lease, workerId: "w-b" } })).toBe("reporting")
    // The lease's worker is gone.
    expect(noModelsReason(workers, unreported, "builder", { lease: { ...lease, workerId: "w-x" } })).toBe("setup")
    expect(noModelsReason(workers, reportedNone, "builder", { local: true })).toBe("none")
    expect(noModelsReason([online(worker("b", "", { localDevices: ["builder"] }), true)], unreported, "builder", { local: true })).toBe(
      "setup",
    )
    // Online, with a provider, but without the agent installed: it never reports.
    const bare = online(
      worker("b", "anthropic", { localDevices: ["builder"], agents: [agent({ providerId: "anthropic", state: "not_installed" })] }),
      true,
    )
    expect(noModelsReason([bare], unreported, "builder", { local: true })).toBe("setup")
    expect(noModelsReason([bare], unreported, "builder", { lease: { providerId: "anthropic", workerId: "w-b" } })).toBe("setup")
  })
})
