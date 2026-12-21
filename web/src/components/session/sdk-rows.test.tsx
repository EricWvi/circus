// @vitest-environment happy-dom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query"
import { cleanup, fireEvent, render, screen } from "@testing-library/react"
import type { ReactNode } from "react"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import { ClientContext } from "@/api/context"
import { queryKeys } from "@/api/query-client"
import type { CircusClient, ModelProvider } from "@/api/types"
import { i18n } from "@/i18n/i18n"
import type { CompactionEvent, ModelRefusalEvent, ModelSwitchEvent, RateLimitEvent } from "@/lib/types"

import { CliNoticeRow, CompactionRow, ModelRefusalRow, ModelSwitchRow, RateLimitRow } from "./sdk-rows"

// Noon UTC; the rows show times in the browser's zone, which is this test's.
const NOW = Date.parse("2026-11-17T12:00:00Z")
const MINUTE = 60_000

beforeEach(() => {
  vi.useFakeTimers()
  vi.setSystemTime(NOW)
})
afterEach(async () => {
  cleanup()
  vi.useRealTimers()
  await i18n.changeLanguage("en")
})

const providers = [
  {
    providerId: "max",
    workerModels: [
      {
        workerId: "w",
        agentVersion: "2.1.3",
        reportedAtUnixMs: 1,
        models: [{ modelId: "claude-fable-5-2", displayName: "Fable 5.2", supportedEfforts: [], defaultEffort: "", supportedSpeeds: [], isDefault: false }],
      },
    ],
  },
] as unknown as ModelProvider[]

/** Renders with the user's providers read already. */
function show(ui: ReactNode) {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity } } })
  queryClient.setQueryData(queryKeys.modelProviders, providers)
  const client = { modelProviders: { listProviders: async () => providers } } as unknown as CircusClient
  return render(
    <ClientContext.Provider value={client}>
      <QueryClientProvider client={queryClient}>{ui}</QueryClientProvider>
    </ClientContext.Provider>,
  )
}

const base = { id: "notice:1", at: "2026-11-17T12:00:00Z" }

describe("a compaction's row", () => {
  const compaction = (fields: Partial<CompactionEvent> = {}): CompactionEvent => ({
    kind: "compaction",
    ...base,
    manual: false,
    preTokens: 71_306,
    postTokens: 13_804,
    summary: "This session is being continued… Summary: 42.",
    commandOutput: "",
    ...fields,
  })

  it("says how far it compacted, and opens to the summary", () => {
    render(<CompactionRow event={compaction()} />)
    const row = screen.getByRole("button", { name: "Context compacted · 71.3k → 13.8k tokens" })
    expect(screen.queryByText(/Summary: 42/)).toBeNull()
    fireEvent.click(row)
    expect(screen.getByText(/Summary: 42/)).toBeTruthy()
  })

  it("says it was manual, the tokens before only when there are no others, and opens to the CLI's answer too", () => {
    render(<CompactionRow event={compaction({ manual: true, postTokens: null, commandOutput: "Compacted" })} />)
    fireEvent.click(screen.getByRole("button", { name: "Context compacted (manual) · 71.3k tokens before" }))
    expect(screen.getByText("Compacted")).toBeTruthy()
  })

  it("is a plain row without a summary or tokens", () => {
    render(<CompactionRow event={compaction({ preTokens: null, summary: "" })} />)
    expect(screen.queryByRole("button")).toBeNull()
    expect(screen.getByText("Context compacted")).toBeTruthy()
  })
})

describe("a rate limit's row", () => {
  const limit = (fields: Partial<RateLimitEvent> = {}): RateLimitEvent => ({
    kind: "rate_limit",
    ...base,
    status: "rejected",
    window: "five_hour",
    resetsAtUnixMs: NOW + 134 * MINUTE,
    percent: null,
    ...fields,
  })
  const time = (unixMs: number) =>
    new Intl.DateTimeFormat("en", { hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).format(unixMs)

  it("is an error card with the window and its reset time in this browser's zone", () => {
    render(<RateLimitRow event={limit()} />)
    const card = document.querySelector('[data-rate-limit="rejected"]')!
    expect(card.textContent).toBe(`5-hour limit reached · resets at ${time(NOW + 134 * MINUTE)}`)
  })

  it("reads a window it doesn't name as the account's usage", () => {
    render(<RateLimitRow event={limit({ window: "overage", resetsAtUnixMs: 0 })} />)
    expect(document.querySelector('[data-rate-limit="rejected"]')!.textContent).toBe("Usage limit reached")
  })

  it("is a quiet line near the limit", () => {
    render(<RateLimitRow event={limit({ status: "allowed_warning", percent: 90 })} />)
    expect(document.querySelector('[data-rate-limit="warning"]')!.textContent).toBe("5-hour usage at 90%")
    cleanup()
    render(<RateLimitRow event={limit({ status: "allowed_warning", window: "", percent: null })} />)
    expect(document.querySelector('[data-rate-limit="warning"]')!.textContent).toBe("Near the usage limit")
  })

  it("names each window so the sentence reads naturally", () => {
    const text = (fields: Partial<RateLimitEvent>) => {
      render(<RateLimitRow event={limit(fields)} />)
      const shown = document.querySelector("[data-rate-limit]")!.textContent
      cleanup()
      return shown
    }
    expect(text({ window: "seven_day", resetsAtUnixMs: 0 })).toBe("Weekly limit reached")
    expect(text({ window: "seven_day_opus", resetsAtUnixMs: 0 })).toBe("Weekly Opus limit reached")
    expect(text({ status: "allowed_warning", window: "seven_day", percent: 90 })).toBe("Weekly usage at 90%")
    expect(text({ status: "allowed_warning", window: "seven_day_sonnet", percent: null })).toBe("Near the weekly Sonnet limit")
  })

  it("speaks Chinese", async () => {
    await i18n.changeLanguage("zh-CN")
    render(<RateLimitRow event={limit({ status: "allowed_warning", percent: 90 })} />)
    expect(document.querySelector('[data-rate-limit="warning"]')!.textContent).toBe("额度已用 90%（5 小时）")
    cleanup()
    render(<RateLimitRow event={limit({ window: "seven_day_opus", resetsAtUnixMs: 0 })} />)
    expect(document.querySelector('[data-rate-limit="rejected"]')!.textContent).toBe("额度已用完（每周 Opus）")
  })
})

describe("a refusal's row", () => {
  const switched = (fields: Partial<ModelSwitchEvent> = {}): ModelSwitchEvent => ({
    kind: "model_switch",
    ...base,
    originalModel: "claude-fable-5-2",
    fallbackModel: "claude-opus-4-8",
    category: "cyber",
    oneResponse: false,
    ...fields,
  })
  const declined = (fields: Partial<ModelRefusalEvent> = {}): ModelRefusalEvent => ({
    kind: "model_refusal",
    ...base,
    originalModel: "claude-fable-5-2",
    category: "cyber",
    ...fields,
  })
  const text = (selector: string) => document.querySelector(selector)!.textContent

  it("names both models as the providers know them, an unknown id as it is, and the category", () => {
    show(<ModelSwitchRow event={switched()} />)
    expect(text("[data-model-switch]")).toBe("Fable 5.2 declined (cyber); switched to claude-opus-4-8")
  })

  it("leaves out a missing category, and says when it applied to one response only", () => {
    show(<ModelSwitchRow event={switched({ category: "", oneResponse: true })} />)
    expect(text('[data-model-switch="response"]')).toBe(
      "Fable 5.2 declined; switched to claude-opus-4-8 · for that one response only",
    )
  })

  it("reads generically without the models' names", () => {
    show(<ModelSwitchRow event={switched({ fallbackModel: "" })} />)
    expect(text("[data-model-switch]")).toBe("The model declined; switched to another model")
  })

  it("is an error without a fallback", () => {
    show(<ModelRefusalRow event={declined()} />)
    expect(text("[data-model-refusal]")).toBe("Fable 5.2 declined (cyber)")
    cleanup()
    show(<ModelRefusalRow event={declined({ category: "" })} />)
    expect(text("[data-model-refusal]")).toBe("Fable 5.2 declined")
  })

  it("speaks Chinese", async () => {
    await i18n.changeLanguage("zh-CN")
    show(<ModelSwitchRow event={switched()} />)
    expect(text("[data-model-switch]")).toBe("Fable 5.2 拒答（cyber），已切换到 claude-opus-4-8")
  })
})

describe("the CLI's own line", () => {
  it("is shown as it is", () => {
    const line = "Fable 5.2's safeguards stopped the response above · continuing once with that noted"
    render(<CliNoticeRow event={{ kind: "cli_notice", ...base, text: line }} />)
    expect(document.querySelector("[data-cli-notice]")!.textContent).toBe(line)
  })
})

it.each([["en", "does not support /loop"], ["zh-CN", "暂不支持 /loop"]])("localizes unsupported commands in %s", async (language, fragment) => {
  await i18n.changeLanguage(language)
  render(<CliNoticeRow event={{ kind: "cli_notice", ...base, command: "loop" }} />)
  expect(document.querySelector("[data-cli-notice]")!.textContent).toContain(fragment)
})
