// @vitest-environment happy-dom
import { cleanup, fireEvent, render, screen } from "@testing-library/react"
import { afterEach, describe, expect, it, vi } from "vitest"

import { TooltipProvider } from "@/components/ui/tooltip"
import { i18n } from "@/i18n/i18n"
import { compactTokens, type RequestLine } from "@/lib/session-events/api-requests"
import type * as ApiRequests from "@/lib/session-events/api-requests"

import { CodexTurnUsageLine, RequestUsageLine } from "./request-usage"

// Counted, to tell whether a line rendered again.
vi.mock("@/lib/session-events/api-requests", async (importOriginal) => {
  const original = await importOriginal<typeof ApiRequests>()
  return { ...original, compactTokens: vi.fn(original.compactTokens) }
})

afterEach(async () => {
  cleanup()
  vi.restoreAllMocks()
  vi.mocked(compactTokens).mockClear()
  await i18n.changeLanguage("en")
})

const LINE: RequestLine = {
  id: "msg_1",
  model: "claude-opus-5-5",
  usage: { read: 391_234, write: 9_100, write5m: 2_100, write1h: 7_000, uncached: 12 },
}

const show = (line: RequestLine) =>
  render(
    <TooltipProvider>
      <RequestUsageLine line={line} />
    </TooltipProvider>,
  )
const lineEl = () => document.querySelector<HTMLElement>("[data-request-usage]")!
const tooltipText = () => screen.queryAllByRole("tooltip").map((t) => t.textContent)

describe("RequestUsageLine", () => {
  it("says the model, the hit ratio and the tokens read, written and uncached, compactly", () => {
    show(LINE)
    // 391,234 ÷ (391,234 + 2,100 + 7,000 + 12) = 97.73…%
    expect(lineEl().textContent).toBe("opus-5-5 · 97.7% hit · read 391k · write 5m 2.1k / 1h 7.0k · uncached 12")
    expect(lineEl().dataset.requestUsage).toBe("msg_1")
  })

  it("never reads 100.0% while some input was written or uncached", () => {
    // 400,000 ÷ 400,153 = 99.96…%
    show({ ...LINE, usage: { read: 400_000, write: 150, write5m: 0, write1h: 150, uncached: 3 } })
    expect(lineEl().textContent).toContain("99.9% hit")
    cleanup()
    show({ ...LINE, usage: { read: 400_000, write: 0, write5m: 0, write1h: 0, uncached: 0 } })
    expect(lineEl().textContent).toContain("100.0% hit")
  })

  it("renders again only when what it shows changed", () => {
    const { rerender } = show(LINE)
    const at = (line: RequestLine) => (
      <TooltipProvider>
        <RequestUsageLine line={line} />
      </TooltipProvider>
    )
    const renders = () => vi.mocked(compactTokens).mock.calls.length
    const first = renders()
    expect(first).toBeGreaterThan(0)
    // The lines are worked out anew on every streamed delta; the usage stays the same object.
    rerender(at({ ...LINE }))
    rerender(at({ id: LINE.id, model: LINE.model, usage: LINE.usage }))
    expect(renders()).toBe(first)
    rerender(at({ ...LINE, usage: { ...LINE.usage, read: 391_300 } }))
    expect(renders()).toBe(2 * first)
    expect(lineEl().textContent).toContain("read 391k")
  })

  it("formats its full numbers with one formatter per language, not one per render", async () => {
    const NumberFormat = vi.spyOn(Intl, "NumberFormat")
    const { rerender } = show(LINE)
    for (let read = 1; read <= 3; read++) {
      rerender(
        <TooltipProvider>
          <RequestUsageLine line={{ ...LINE, usage: { ...LINE.usage, read } }} />
        </TooltipProvider>,
      )
    }
    fireEvent.click(lineEl())
    await screen.findAllByRole("tooltip")
    expect(NumberFormat.mock.calls.filter(([language]) => language === "en").length).toBeLessThanOrEqual(1)
  })

  it("gives the writes' sum when the response didn't split them", () => {
    show({ ...LINE, usage: { read: 3_000, write: 1_000, write5m: null, write1h: null, uncached: 0 } })
    expect(lineEl().textContent).toBe("opus-5-5 · 75.0% hit · read 3.0k · write 1.0k · uncached 0")
  })

  it("shows the full numbers on its tooltip, which focus or a click opens", async () => {
    show(LINE)
    expect(lineEl().tabIndex).toBe(0)
    fireEvent.click(lineEl())
    const [tip] = await screen.findAllByRole("tooltip")
    expect(tip.textContent).toBe(
      [
        "Modelclaude-opus-5-5",
        "Cache hit ratio97.7%",
        "Cache read391,234",
        "Cache write, 5 min2,100",
        "Cache write, 1 hour7,000",
        "Uncached input12",
        "All input400,346",
      ].join(""),
    )
  })

  it("leaves out the split from the tooltip when there is none", async () => {
    show({ ...LINE, usage: { read: 3_000, write: 1_000, write5m: null, write1h: null, uncached: 0 } })
    fireEvent.click(lineEl())
    await screen.findAllByRole("tooltip")
    expect(tooltipText()[0]).toContain("Cache write1,000")
    expect(tooltipText()[0]).not.toContain("5 min")
  })

  it("is translated", async () => {
    await i18n.changeLanguage("zh-CN")
    show(LINE)
    expect(lineEl().textContent).toBe("opus-5-5 · 命中 97.7% · 读出 391k · 写入 5 分钟 2.1k / 1 小时 7.0k · 未缓存 12")
    fireEvent.click(lineEl())
    await screen.findAllByRole("tooltip")
    expect(tooltipText()[0]).toContain("缓存写入（5 分钟）2,100")
  })
})

describe("CodexTurnUsageLine", () => {
  const showTurn = (write: number) =>
    render(
      <TooltipProvider>
        <CodexTurnUsageLine
          turn={{ seq: 9, usage: { read: 28_928, write, write5m: null, write1h: null, uncached: 9_439 }, durationMs: 14_656, after: null }}
          model="gpt-5.6-luna"
        />
      </TooltipProvider>,
    )
  const turnEl = () => document.querySelector<HTMLElement>("[data-codex-turn-usage]")!

  it("leaves the cache writes out while Codex reports none", async () => {
    showTurn(0)
    // 28,928 ÷ (28,928 + 9,439) = 75.39…%
    expect(turnEl().textContent).toBe("gpt-5.6-luna · 75.3% hit · read 29k · uncached 9.4k · 14.7s")
    fireEvent.click(turnEl())
    const [tip] = await screen.findAllByRole("tooltip")
    expect(tip.textContent).toBe(
      ["Modelgpt-5.6-luna", "Cache hit ratio75.3%", "Cache read28,928", "Uncached input9,439", "All input38,367", "Duration14.7s"].join(""),
    )
  })

  it("shows them, as one number, when it reports some: the hit ratio and the total count them", async () => {
    showTurn(1_633)
    // 28,928 ÷ (28,928 + 1,633 + 9,439) = 72.32%
    expect(turnEl().textContent).toBe("gpt-5.6-luna · 72.3% hit · read 29k · write 1.6k · uncached 9.4k · 14.7s")
    fireEvent.click(turnEl())
    const [tip] = await screen.findAllByRole("tooltip")
    expect(tip.textContent).toBe(
      [
        "Modelgpt-5.6-luna",
        "Cache hit ratio72.3%",
        "Cache read28,928",
        "Cache write1,633",
        "Uncached input9,439",
        "All input40,000",
        "Duration14.7s",
      ].join(""),
    )
  })
})
