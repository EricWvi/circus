// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from "vitest"

import type { Worker, WorkerAgent } from "@/api/types"

import {
  availableModels,
  effectiveModel,
  eligibleWorkers,
  isModelAlias,
  loadSelection,
  modelIdName,
  modelName,
  resolvedModel,
  runsOtherModel,
  saveSelection,
  sessionEffort,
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

const providers = [
  { providerId: "anthropic", models: ["fable", "opus", "sonnet", "haiku"] },
  { providerId: "legacy", models: ["fable", "legacy-opus", "sonnet", "haiku"] },
  { providerId: "proxy", models: ["proxy-fable", "opus", "proxy-sonnet", "proxy-haiku"] },
]

describe("the models a session can choose", () => {
  it("are those of the worker on the location's machine first, then the other workers', for remote mode", () => {
    const workers = [
      worker("cloud", "anthropic"),
      worker("devbox", "proxy", { localDevices: ["devbox"] }),
      worker("old", "legacy"),
    ]
    expect(eligibleWorkers(workers, "devbox").map((w) => w.workerId)).toEqual(["w-devbox", "w-cloud", "w-old"])
    // The proxy's own order first (the default is its first), then the
    // rest in the providers' order, each model once.
    expect(availableModels(workers, providers, "devbox")).toEqual([
      "proxy-fable",
      "opus",
      "proxy-sonnet",
      "proxy-haiku",
      "fable",
      "sonnet",
      "haiku",
      "legacy-opus",
    ])
  })

  it("are the other workers' when the location's own worker has no provider or lacks the agent", () => {
    const others = [worker("cloud", "anthropic")]
    expect(availableModels([worker("win", "", { localDevices: ["win"] }), ...others], providers, "win")).toEqual([
      "fable",
      "opus",
      "sonnet",
      "haiku",
    ])
    const notInstalled = worker("devbox", "proxy", {
      localDevices: ["devbox"],
      agents: [agent({ providerId: "proxy", state: "not_installed" })],
    })
    expect(eligibleWorkers([notInstalled, ...others], "devbox").map((w) => w.workerId)).toEqual(["w-cloud"])
    expect(availableModels([notInstalled, ...others], providers, "devbox")).toEqual(["fable", "opus", "sonnet", "haiku"])
  })

  it("are only those of the machine's worker for a session in local mode, whatever it has installed", () => {
    const local = worker("devbox", "proxy", { localDevices: ["devbox"], agents: [agent({ providerId: "proxy", state: "outdated" })] })
    const workers = [worker("cloud", "anthropic"), local]
    expect(availableModels(workers, providers, "devbox", "claude_code", "", true)).toEqual([
      "proxy-fable",
      "opus",
      "proxy-sonnet",
      "proxy-haiku",
    ])
    // Its worker lost its provider (or left): nothing to choose.
    expect(availableModels([worker("cloud", "anthropic"), worker("devbox", "", { localDevices: ["devbox"] })], providers, "devbox", "claude_code", "", true)).toEqual([])
    expect(availableModels([worker("cloud", "anthropic")], providers, "devbox", "claude_code", "", true)).toEqual([])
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
    expect(availableModels(workers, providers, "builder")).toEqual([
      "fable",
      "opus",
      "sonnet",
      "haiku",
      "legacy-opus",
      "proxy-fable",
      "proxy-sonnet",
      "proxy-haiku",
    ])
  })

  it("are only those of the lease's provider while the session holds a lease", () => {
    const workers = [worker("a", "anthropic"), worker("b", "proxy")]
    expect(availableModels(workers, providers, "builder", "claude_code", "proxy")).toEqual([
      "proxy-fable",
      "opus",
      "proxy-sonnet",
      "proxy-haiku",
    ])
    // Also a provider no eligible worker uses now (chosen anew since the lease was taken).
    expect(availableModels(workers, providers, "builder", "claude_code", "legacy")).toEqual([
      "fable",
      "legacy-opus",
      "sonnet",
      "haiku",
    ])
  })

  it("leave out providers the list doesn't have (deleted since)", () => {
    expect(availableModels([worker("a", "gone")], providers, "builder")).toEqual([])
  })

  it("tell Claude Code's aliases from model ids", () => {
    expect(["fable", "opus", "sonnet", "haiku"].every(isModelAlias)).toBe(true)
    expect(isModelAlias("claude-opus-4-5")).toBe(false)
    expect(isModelAlias("Opus")).toBe(false)
  })
})

describe("the effort", () => {
  it("reads a level this client doesn't know as the default", () => {
    expect(sessionEffort("xhigh")).toBe("xhigh")
    expect(sessionEffort("")).toBe("")
    // Codex's levels are known too.
    expect(sessionEffort("ultra")).toBe("ultra")
    expect(sessionEffort("minimal")).toBe("minimal")
    expect(sessionEffort("turbo")).toBe("")
  })
})

describe("the stored selection", () => {
  afterEach(() => {
    vi.restoreAllMocks()
    window.localStorage.clear()
  })

  it("round-trips through this browser's storage", () => {
    expect(loadSelection()).toEqual({ agent: "claude_code", model: "", effort: "" })
    saveSelection({ agent: "claude_code", model: "opus", effort: "high" })
    expect(loadSelection()).toEqual({ agent: "claude_code", model: "opus", effort: "high" })
  })

  it("drops what it can't read", () => {
    window.localStorage.setItem("circus.modelSelection", "{")
    expect(loadSelection()).toEqual({ agent: "claude_code", model: "", effort: "" })
    window.localStorage.setItem("circus.modelSelection", JSON.stringify({ agent: "codex", model: 7, effort: "ultra" }))
    expect(loadSelection()).toEqual({ agent: "claude_code", model: "", effort: "" })
  })

  it("works without storage", () => {
    // Blocked site data: the accessor itself throws.
    vi.spyOn(window, "localStorage", "get").mockImplementation(() => {
      throw new Error("blocked")
    })
    expect(() => saveSelection({ agent: "claude_code", model: "opus", effort: "" })).not.toThrow()
    expect(loadSelection()).toEqual({ agent: "claude_code", model: "", effort: "" })
  })

  it("falls back to the first model offered when the stored one isn't", () => {
    expect(effectiveModel("opus", ["fable", "opus"])).toBe("opus")
    expect(effectiveModel("legacy-opus", ["fable", "opus"])).toBe("fable")
    expect(effectiveModel("", ["sonnet"])).toBe("sonnet")
    expect(effectiveModel("opus", [])).toBe("")
  })
})

describe("a model's resolved name", () => {
  const resolved = (at: number, ...entries: [value: string, modelId: string, displayName: string][]) => ({
    resolvedAtUnixMs: at,
    resolvedModels: entries.map(([value, modelId, displayName]) => ({ value, modelId, displayName })),
  })

  it("is today's name while no provider resolved the value", () => {
    expect(resolvedModel("opus", [])).toBeUndefined()
    expect(modelName("opus", [])).toEqual({ name: "Opus" })
    expect(modelName("proxy-opus", [resolved(5, ["sonnet", "claude-sonnet-5-5", "Sonnet 5.5"])])).toEqual({ name: "proxy-opus" })
  })

  it("is the resolved name, with the model id, once a provider resolved it", () => {
    const list = [resolved(0), resolved(5, ["opus", "claude-opus-5-5", "Opus 5.5"])]
    expect(modelName("opus", list)).toEqual({ name: "Opus 5.5", modelId: "claude-opus-5-5" })
    // A model id resolves like an alias does.
    expect(modelName("proxy-x", [resolved(5, ["proxy-x", "claude-haiku-5-5", "Haiku 5.5"])])).toEqual({
      name: "Haiku 5.5",
      modelId: "claude-haiku-5-5",
    })
  })

  it("falls back to the model id when the CLI gave no name", () => {
    expect(modelName("opus", [resolved(5, ["opus", "claude-opus-5-5", ""])])).toEqual({
      name: "claude-opus-5-5",
      modelId: "claude-opus-5-5",
    })
  })

  it("is the newest report's when providers resolve the value differently, whatever their order", () => {
    const old = resolved(100, ["opus", "claude-opus-5-0", "Opus 5"])
    const newer = resolved(200, ["opus", "claude-opus-5-5", "Opus 5.5"])
    // The newest report doesn't have it: the older one that does counts.
    const newest = resolved(300, ["sonnet", "claude-sonnet-5-5", "Sonnet 5.5"])
    expect(modelName("opus", [old, newer, newest]).name).toBe("Opus 5.5")
    expect(modelName("opus", [newest, newer, old]).name).toBe("Opus 5.5")
    // On a tie the first in the list counts.
    expect(modelName("opus", [resolved(200, ["opus", "a", "A"]), resolved(200, ["opus", "b", "B"])]).name).toBe("A")
  })
})

describe("the model the CLI runs", () => {
  const resolved = (at: number, ...entries: [value: string, modelId: string, displayName: string][]) => ({
    resolvedAtUnixMs: at,
    resolvedModels: entries.map(([value, modelId, displayName]) => ({ value, modelId, displayName })),
  })
  const list = [resolved(5, ["opus", "claude-opus-5-5", "Opus 5.5"], ["fable", "claude-fable-5-2", "Fable 5.2"])]

  it("is named as a provider's CLI resolved that id, else as it is", () => {
    expect(modelIdName("claude-opus-5-5", list)).toEqual({ name: "Opus 5.5", modelId: "claude-opus-5-5" })
    expect(modelIdName("claude-opus-4-8", list)).toEqual({ name: "claude-opus-4-8" })
    expect(modelIdName("claude-opus-4-8", [])).toEqual({ name: "claude-opus-4-8" })
  })

  const report = (model: string, selectedModel: string) => ({ model, selectedModel })

  it("differs from what the CLI was switched to when that resolves to another id", () => {
    expect(runsOtherModel(report("claude-opus-4-8", "fable"), list)).toBe(true)
    expect(runsOtherModel(report("claude-fable-5-2", "fable"), list)).toBe(false)
  })

  it("is compared with nothing when the selection resolves to no id, or the CLI named none", () => {
    expect(runsOtherModel(report("claude-opus-4-8", "sonnet"), list)).toBe(false)
    expect(runsOtherModel(report("claude-opus-4-8", "proxy-model"), list)).toBe(false)
    expect(runsOtherModel(report("", "fable"), list)).toBe(false)
    // A report that names no selection.
    expect(runsOtherModel(report("claude-opus-4-8", ""), list)).toBe(false)
  })
})
